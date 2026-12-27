/**
 * ADR 0339 — the visitor-facing funnel viewer at `/fn/:orgId/:slug` (bare
 * PublicShell). Composes, never re-implements: the funnel public JSON API
 * (entry + routed `/next`), the public page read + `RenderSections('public')`
 * for the bound CMS page (experiments/localization apply verbatim), and the
 * ADR 0331 form section via the forms embed seam — a submission carries
 * `formContext` + the visitor key and auto-advances; every step also offers a
 * Continue CTA so non-capture steps have a path.
 *
 * ROUND 2 (UX_UPGRADE-funnels VP-R2-0/2/3/6) — the interaction core:
 * - `advance()` is the ONE loader for a successful advance: it renders from
 *   the `/next` payload and stamps `?step` WITHOUT re-triggering the URL
 *   effect (FN-R2-2 — the old double-load flashed a skeleton over the already-
 *   rendered step, unmounted the live region mid-announcement, DOUBLE-COUNTED
 *   `step_viewed` server-side, and added a second failure lane).
 * - A page-read failure NEVER destroys a session in progress (FN-R2-1 — the
 *   round-1 FN-G4 fix, applied one layer further down): with a step on screen,
 *   any failed load renders the retryable notice, not `unavailable`.
 * - Entry reads are DISCRIMINATED (FN-R2-4): 404 keeps the uniform
 *   "unavailable" posture; 5xx/network get a designed load-failed state with a
 *   working Retry. A dead `?step` deep link falls back to the entry instead of
 *   dead-ending (FN-R2-5).
 * - Completion is announced and carries the operator-authored `completionCta`
 *   when one exists (FN-R2-6/FN-G5). Completion is deliberately NOT a URL
 *   state: refreshing the last step re-serves it, and the server's same-`from`
 *   completion guard (VP-R2-1) absorbs a re-advance without double counting.
 */

import { isInternalHref } from '../../../lib/internalHref.js';
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { config, fetchOpts } from '../../../client/config.js';
import { Notice } from '../../../ui/Notice.js';
import { StateCard } from '../../../ui/StateCard.js';
import { Skeleton } from '../../../ui/Skeleton.js';
import { ArrowLeftIcon, CheckIcon, SearchIcon } from '../../../ui/icons/index.js';
import { RenderSections } from '../../cms/SectionRenderer.js';
import type { Section } from '../../cms/cmsClient.js';
import { fetchPublicPageResult } from '../../site/siteClient.js';
import { getVisitorKey, consentTokenFor } from '../../site/visitorConsent.js';
import { noteLanding, trackPageview, utmParams, visitSource } from '../../site/visitorSignal.js';
import { useVisitorConsent } from '../../site/useVisitorConsent.js';
import { VisitorConsentBanner } from '../../site/VisitorConsentBanner.js';
import { FormEmbedProvider } from '../../forms/render/embedContext.js';
import { FunnelCheckoutPanel, FunnelOneClickPanel, waitForPaid, type Purchase, type StepOffer } from './FunnelOfferPanel.js';
import { clearPlace, readPlace, resumeLinkUrl, savePlace } from './funnelResume.js';
import { copyToClipboard } from '../../../ui/copyToClipboard.js';
import { HEAT_PAGE, usePublicHeat } from '../../site/usePublicHeat.js';

// FRM-10 (ADR-1324) — forms that open over a step; never on a money or application step.
const FormDisplays = lazy(() => import('../../forms/FormDisplays.js').then((m) => ({ default: m.FormDisplays })));

interface ViewStep {
  ix: number;
  stepId: string;
  kind: string;
  name?: string;
  pageSlug: string;
  formContext?: { funnelId: string; stepId: string };
  /** ADR 0948 P2c — what a money step sells (checkout, upsell, downsell). */
  offer?: StepOffer;
}
interface ViewPayload {
  /** ADR 0559 — `resumeLinks` is present only when the operator opted this funnel in. */
  funnel: { slug: string; name: string; resumeLinks?: boolean };
  stepCount: number;
  step?: ViewStep;
  complete?: boolean;
  /** VP-R2-3 (FN-G5) — the operator-authored "what now" for a finished funnel. */
  completionCta?: { label: string; url: string };
  /** ADR 1326 D2 — on the entry, where this consented visitor stopped last time
   *  (kept by the server, so it holds across browsers that share the visitor key). */
  resume?: { stepIx: number; stepId: string };
}

/** ADR 1322 D3 — the referring site's HOST only (never its path), so the server can
 *  name one source word for the step's counts. Nothing is sent without a referrer. */
function referrerHostParam(orgId: string): { ref?: string } {
  const r = visitSource(orgId).referrer;
  if (!r) return {};
  try { return { ref: new URL(r).hostname }; } catch { return {}; }
}
const PUB = (orgId: string) => `${config.baseUrl}/host/openwop-app/public/${encodeURIComponent(orgId)}/funnels`;

type ViewState =
  | { kind: 'loading' }
  | { kind: 'unavailable' }
  /** The READ failed (5xx/network) — a different fact from "gone" (FN-R2-4). */
  | { kind: 'loadFailed' }
  | { kind: 'complete'; funnelName: string; cta?: { label: string; url: string } | undefined }
  | { kind: 'step'; payload: ViewPayload; step: ViewStep; sections: Section[] };

type CallResult = { status: 'ok'; payload: ViewPayload } | { status: 'notFound' } | { status: 'error' };

/** An authored CTA URL is either an internal path or http(s) — never rendered otherwise. */
const safeCtaUrl = (url: string): boolean => isInternalHref(url) || /^https?:\/\//i.test(url); // ADR 0836 D7

/**
 * ADR 0948 P2c — the purchase this visitor just paid for, if any. The checkout
 * returns from Stripe with `#order=…&ft=…` in the FRAGMENT (never sent to a server,
 * never in a Referer). It is read once, kept for this tab only (sessionStorage, per
 * funnel), and removed from the address bar so a copied link never carries it.
 */
const PURCHASE_KEY = (orgId: string, slug: string): string => `funnel-purchase:${orgId}:${slug}`;
function takePurchase(orgId: string, slug: string): Purchase | null {
  if (typeof window === 'undefined') return null;
  const hash = new URLSearchParams(window.location.hash.replace(/^#/, ''));
  const orderId = hash.get('order'); const ft = hash.get('ft');
  if (orderId && ft) {
    try { window.sessionStorage.setItem(PURCHASE_KEY(orgId, slug), JSON.stringify({ orderId, ft })); } catch { /* private mode: memory only */ }
    window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}`);
    return { orderId, ft };
  }
  try {
    const raw = window.sessionStorage.getItem(PURCHASE_KEY(orgId, slug));
    const p = raw ? (JSON.parse(raw) as Partial<Purchase>) : null;
    return p && typeof p.orderId === 'string' && typeof p.ft === 'string' ? { orderId: p.orderId, ft: p.ft } : null;
  } catch { return null; }
}
const MONEY_KINDS = new Set(['checkout', 'upsell', 'downsell']);
/** Steps that only make sense right after a purchase in this tab: never a saved place. */
const OFFER_KINDS = new Set(['upsell', 'downsell']);

export function FunnelViewerPage({ orgId, slug }: { orgId: string; slug: string }): JSX.Element {
  const { t } = useTranslation('funnels');
  const [state, setState] = useState<ViewState>({ kind: 'loading' });
  const [advancing, setAdvancing] = useState(false);
  // FN-G4 — an advance that fails must NOT wipe the funnel. Losing a
  // part-completed funnel to one flaky request is the worst thing this screen
  // can do, so ANY failed load with a step on screen keeps it and offers retry.
  const [advanceFailed, setAdvanceFailed] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  // BEH-01 (ADR 1288) — each step's clicks, under its own key: a funnel is many pages.
  usePublicHeat(orgId, state.kind === 'step' ? HEAT_PAGE.funnelStep(slug, state.step.stepId) : null);
  // ADR 0860 D5 — the visitor key exists only once the visitor's decision allows
  // it, and is read in an EFFECT (it may write storage), never during render. The
  // ref feeds the loaders; the state feeds the embedded form's context. A decision
  // that changes mid-funnel (the banner) applies from the next request on.
  const consent = useVisitorConsent(orgId);
  const vkRef = useRef<string | null>(null);
  const [vk, setVk] = useState<string | null>(null);
  useLayoutEffect(() => {
    // Keep the visit's campaign tags before the first load: a step that rewrites the
    // address, or the return from the payment page, no longer has them.
    noteLanding(orgId);
    vkRef.current = getVisitorKey(orgId);
    setVk(vkRef.current);
  }, [orgId, consent.decision]);
  // ADR 1276 D4 (ANL-03) — one pageview per funnel opened, for the funnel's address.
  // Steps do not change the address; per-step views stay the funnel report's.
  useEffect(() => trackPageview(orgId), [orgId, slug]);
  const [purchase] = useState<Purchase | null>(() => takePurchase(orgId, slug));
  const consentHeaders = useCallback((): Record<string, string> => {
    const token = vkRef.current ? consentTokenFor(orgId) : undefined;
    return {
      ...(token ? { 'x-openwop-consent-token': token } : {}),
      // ADR 0948 P2c — the server routes past an offer step from THIS purchase's
      // recorded decision; the capability rides headers, never the URL.
      ...(purchase ? { 'x-openwop-funnel-order': purchase.orderId, 'x-openwop-funnel-offer': purchase.ft } : {}),
    };
  }, [orgId, purchase]);
  // FRMX-1 — the step lives in the URL (`?step=ix`): browser Back walks the
  // funnel (each advance pushes), refresh re-serves the CURRENT step, and a
  // step is deep-linkable. `?step` is a VIEW pointer only — completion events
  // still come solely from the server's /next accounting.
  const [searchParams, setSearchParams] = useSearchParams();
  // ADR 0948 D4 — a visitor RETURNING to a webinar step (ADR 0955's link) carries
  // their registration as `?submission=`; the server derives the attendance outcome
  // from it. Read once: it identifies the visitor's own registration, nothing else.
  const returnSubmission = useRef<string | null>(searchParams.get('submission'));
  const stepParam = searchParams.get('step');
  // ADR 0948 P2c — back from Stripe on the checkout step (`?paid=1` / `?canceled=1`).
  const [payReturn, setPayReturn] = useState<'waiting' | 'slow' | 'canceled' | null>(() =>
    searchParams.get('paid') === '1' ? 'waiting' : searchParams.get('canceled') === '1' ? 'canceled' : null);
  const stepRef = useRef<HTMLDivElement | null>(null);
  // ADR 0559 — the router's path (the funnel page), the base of the resume link.
  const location = useLocation();
  // FUN-03 — a returning visitor's place. Offered once per page load, and only on a
  // plain entry link: a link that names a step, a registration or a payment return
  // already says where the visitor is going.
  const plainEntry = useRef(stepParam === null && !searchParams.has('submission') && !searchParams.has('paid') && !searchParams.has('canceled'));
  const placeChecked = useRef(false);
  const [resumeIx, setResumeIx] = useState<number | null>(null);
  // VP-R2-0 — when advance() stamps ?step after rendering from its own
  // payload, the URL effect must NOT reload (the double-load defect). The ref
  // names the param value the effect should swallow exactly once.
  const skipParamLoad = useRef<string | null>(null);
  // A Back click during an in-flight advance wins: the advance's late
  // resolution must not yank the visitor forward (FN-R2-8).
  const navGen = useRef(0);
  // FN-R2-5 — one entry-fallback attempt per dead deep link.
  const entryFallbackTried = useRef(false);
  // Whether a step is currently rendered — read by the URL effect to decide
  // between "blank to skeleton" (first load) and "keep the session on screen"
  // (Back navigation), without adding `state` to its deps.
  const hasStepRef = useRef(false);
  hasStepRef.current = state.kind === 'step';

  const call = useCallback(async (suffix: string): Promise<CallResult> => {
    try {
      const r = await fetch(`${PUB(orgId)}/${encodeURIComponent(slug)}${suffix}`, fetchOpts({ headers: consentHeaders() }));
      if (r.status === 404 || r.status === 410) return { status: 'notFound' };
      if (!r.ok) return { status: 'error' };
      return { status: 'ok', payload: (await r.json()) as ViewPayload };
    } catch {
      return { status: 'error' };
    }
  }, [orgId, slug, consentHeaders]);

  /** ADR 1326 D2 — "Start again" also removes the place the server kept. Best
   *  effort: the offer is already gone from the screen either way. */
  const forgetKeptPlace = useCallback((): void => {
    const key = vkRef.current;
    if (!key) return;
    void fetch(`${PUB(orgId)}/${encodeURIComponent(slug)}/visit?${new URLSearchParams({ vk: key }).toString()}`, fetchOpts({ method: 'DELETE', headers: consentHeaders() })).catch(() => undefined);
  }, [orgId, slug, consentHeaders]);

  /** Render a payload. `hasSession` = a step is on screen and must survive any
   *  failure (FN-R2-1). Returns true when something rendered. */
  const show = useCallback(async (result: CallResult, hasSession: boolean, isStale: () => boolean): Promise<boolean> => {
    // R2R F1 — EVERY state commit re-checks staleness: the page read below is
    // the slow half of a load, and a Back clicked during it must win (the
    // navGen guard used to cover only the first await).
    if (result.status !== 'ok') {
      if (isStale()) return false;
      if (hasSession) { setAdvanceFailed(true); return false; }
      setState(result.status === 'notFound' ? { kind: 'unavailable' } : { kind: 'loadFailed' });
      return false;
    }
    const payload = result.payload;
    if (payload.complete || !payload.step) {
      if (isStale()) return false;
      const cta = payload.completionCta && payload.completionCta.label && safeCtaUrl(payload.completionCta.url)
        ? payload.completionCta : undefined;
      setState({ kind: 'complete', funnelName: payload.funnel.name, cta });
      return true;
    }
    const page = await fetchPublicPageResult(orgId, payload.step.pageSlug, vkRef.current, vkRef.current ? consentTokenFor(orgId) : undefined);
    if (isStale()) return false;
    if (page.status !== 'ok') {
      // FN-R2-1 — the round-1 lesson applied one layer down: a page-read blip
      // must not cost the visitor their part-completed funnel.
      if (hasSession) { setAdvanceFailed(true); return false; }
      setState(page.status === 'notFound' ? { kind: 'unavailable' } : { kind: 'loadFailed' });
      return false;
    }
    setState({ kind: 'step', payload, step: payload.step, sections: page.page.sections });
    return true;
  }, [orgId]);

  useEffect(() => {
    // VP-R2-0 — a param advance() already rendered: swallow exactly once.
    // R2R F2 — the ref clears on EVERY run (a stale stamp must never swallow a
    // later legitimate Back/forward to the same value).
    const skip = skipParamLoad.current;
    skipParamLoad.current = null;
    if (skip !== null && skip === stepParam) return;
    const gen = ++navGen.current;
    const hadStep = hasStepRef.current;
    // With a step on screen (in-page Back / browser Back), keep it visible
    // while the earlier step loads — blanking to a skeleton would unmount the
    // live region and flash (the FN-R2-2 family).
    if (!hadStep) setState({ kind: 'loading' });
    setAdvanceFailed(false);
    const ix = stepParam !== null ? Number.parseInt(stepParam, 10) : NaN;
    const path = Number.isInteger(ix) && ix >= 0 ? `/steps/${ix}` : '';
    const key = vkRef.current;
    // The campaign tags ride every step request: the funnel's routing rules and its
    // step events read them, and neither needs a visitor key.
    const q = new URLSearchParams({ ...(key ? { vk: key } : {}), ...utmParams(visitSource(orgId).utm), ...referrerHostParam(orgId) }).toString();
    void call(`${path}${q ? `?${q}` : ''}`).then(async (r) => {
      if (gen !== navGen.current) return; // a newer navigation superseded this load
      // FN-R2-5 — a dead ?step deep link falls back to the ENTRY once instead
      // of dead-ending a funnel whose start is alive.
      if (r.status === 'notFound' && path && !entryFallbackTried.current) {
        entryFallbackTried.current = true;
        // R2R F5 — drop only `step`; a shared link's utm_* params survive.
        setSearchParams((prev) => { const nxt = new URLSearchParams(prev); nxt.delete('step'); return nxt; }, { replace: true });
        return;
      }
      const rendered = await show(r, hadStep, () => gen !== navGen.current);
      if (rendered && hadStep) { window.scrollTo({ top: 0 }); stepRef.current?.focus(); }
    });
    // Back/forward + deep-link both land here via stepParam.
  }, [call, show, orgId, stepParam, loadAttempt, setSearchParams]);

  /**
   * ADR 0584 §Correction (FORM-FUNNEL-1) — `submissionId` rides the advance.
   *
   * The server needs it to honour "a quarantined submission fires no
   * funnel-completion event": the completion is emitted by THIS request, and
   * without the id the route cannot tell a held submission's advance from a
   * real one. The visitor still advances either way — this suppresses an
   * analytics event, not a step — so nothing here leaks whether a submission
   * was held (the anti-oracle property ADR 0584 Decision 1 turns on).
   */
  const advance = useCallback(async (fromStepId: string, submissionId?: string): Promise<void> => {
    setAdvancing(true);
    setAdvanceFailed(false);
    const gen = ++navGen.current;
    try {
      const key = vkRef.current;
      const sub = submissionId ?? returnSubmission.current ?? undefined;
      const q = new URLSearchParams({ from: fromStepId, ...(key ? { vk: key } : {}), ...(sub ? { submission: sub } : {}), ...utmParams(visitSource(orgId).utm), ...referrerHostParam(orgId) });
      const r = await call(`/next?${q.toString()}`);
      if (gen !== navGen.current) return; // Back was clicked mid-flight — it wins
      // FN-G4 — distinguish "this advance failed" from "this funnel is gone".
      const rendered = await show(r, true, () => gen !== navGen.current);
      if (!rendered || gen !== navGen.current) return;
      // VP-R2-0 — stamp the URL WITHOUT reloading (advance already rendered);
      // FRMX-1 — push, so browser Back returns to the previous step; FRMX-2 —
      // land focus at the top of the new content. The live region stays
      // MOUNTED through all of this, so the stage change actually announces.
      if (r.status === 'ok' && r.payload.step) {
        const ix = String(r.payload.step.ix);
        // R2R F2 — a self-routed step resolves to the CURRENT ix: stamping the
        // same value never re-fires the effect, so never arm the skip for it.
        if (ix !== stepParam) {
          skipParamLoad.current = ix;
          // R2R F5 — merge, never replace: utm_* params on a shared link survive.
          setSearchParams((prev) => { const nxt = new URLSearchParams(prev); nxt.set('step', ix); return nxt; });
        }
      }
      window.scrollTo({ top: 0 });
      stepRef.current?.focus();
    } finally {
      setAdvancing(false);
    }
  }, [call, show, orgId, stepParam, setSearchParams]);

  /** FN-G2 — an in-page Back. The step already lives in the URL, so this is a
   *  view-pointer move: it re-serves an EARLIER step and never completes one,
   *  so nothing the visitor already did is undone. REPLACES rather than pushes
   *  (FN-R2-8): pushing made browser-Back move you FORWARD after an in-page
   *  Back, and grew history one entry per hop.
   *
   *  The router moves the address in a React TRANSITION, so a step advance()
   *  rendered can be on screen while `?step` still names the step before it.
   *  A Back clicked then writes the value the address already holds: no change,
   *  so the URL effect never runs and the visitor stays on the later step (the
   *  replace still overwrites the pending push, so the address ends right). In
   *  that case the load is asked for directly. Otherwise the address change
   *  loads it, so the normal Back still loads once. A pending advance stamp
   *  must never swallow Back's own move either. */
  const goBack = useCallback((toIx: number): void => {
    navGen.current += 1; // an in-flight advance must not yank us forward
    skipParamLoad.current = null;
    setAdvanceFailed(false);
    const to = String(toIx);
    setSearchParams((prev) => { const nxt = new URLSearchParams(prev); nxt.set('step', to); return nxt; }, { replace: true });
    if (stepParam === to) setLoadAttempt((n) => n + 1);
  }, [setSearchParams, stepParam]);

  // ADR 0948 P2c — after payment, wait for the webhook to mark the purchase paid,
  // then move on; the server routes to the first offer. The return flags leave the
  // URL so a refresh does not wait again.
  const waitedFor = useRef<string | null>(null);
  useEffect(() => {
    if (state.kind !== 'step' || payReturn !== 'waiting' || state.step.kind !== 'checkout') return;
    // Back with `?paid=1` but no purchase in this tab (a shared link, a new tab, a
    // dropped fragment): nothing to wait for, so never hold the visitor on a spinner.
    if (!purchase) { setPayReturn('slow'); return; }
    const funnelId = state.step.formContext?.funnelId;
    if (!funnelId || waitedFor.current === state.step.stepId) return;
    waitedFor.current = state.step.stepId;
    const fromStepId = state.step.stepId;
    setSearchParams((prev) => { const nxt = new URLSearchParams(prev); nxt.delete('paid'); return nxt; }, { replace: true });
    void waitForPaid(orgId, funnelId, fromStepId, purchase).then((paid) => {
      if (!paid) { setPayReturn('slow'); return; }
      setPayReturn(null);
      void advance(fromStepId);
    });
  }, [state, payReturn, purchase, orgId, advance, setSearchParams]);

  // FUN-03 — keep the visitor's place on their device, within their consent decision.
  useEffect(() => {
    if (state.kind === 'complete') { clearPlace(orgId, slug); setResumeIx(null); return; }
    if (state.kind !== 'step') return;
    if (consent.decision === 'denied') { clearPlace(orgId, slug); setResumeIx(null); return; }
    const { ix, kind } = state.step;
    const stepCount = state.payload.stepCount;
    if (!placeChecked.current) {
      placeChecked.current = true;
      if (plainEntry.current && ix === 0) {
        // ADR 1326 D2 — the server's kept place first; the device's own as before.
        const kept = state.payload.resume;
        if (kept && Number.isInteger(kept.stepIx) && kept.stepIx > 0 && kept.stepIx < stepCount) setResumeIx(kept.stepIx);
        else {
          const place = readPlace(orgId, slug, Date.now());
          if (place && place.stepCount === stepCount) setResumeIx(place.ix);
        }
      }
    }
    if (ix > 0) {
      setResumeIx(null);
      if (consent.decision === 'allowed' && !OFFER_KINDS.has(kind)) savePlace(orgId, slug, { ix, stepCount }, Date.now());
    }
  }, [state, consent.decision, orgId, slug]);

  // FN-R2-9 — the tab is titled per step (funnel name — stage), undone on exit.
  useEffect(() => {
    if (typeof document === 'undefined' || state.kind !== 'step') return;
    const prev = document.title;
    const name = state.step.name ? ` — ${state.step.name}` : '';
    document.title = `${state.payload.funnel.name}${name}`;
    return () => { document.title = prev; };
  }, [state]);

  // ADR 0860 D6 — every state carries the choice, end states included (the footer
  // control must not vanish when the funnel completes or fails to load).
  const consentLayer = <VisitorConsentBanner orgId={orgId} />;
  if (state.kind === 'loading') return <div className="u-p-4" role="status" aria-label={t('common:loading')}><Skeleton /></div>;
  if (state.kind === 'unavailable') {
    return <><StateCard announce icon={<SearchIcon />} title={t('viewerUnavailableTitle')} body={t('viewerUnavailableBody')} />{consentLayer}</>;
  }
  if (state.kind === 'loadFailed') {
    // FN-R2-4 — the read failed; the funnel may well exist. Never claim
    // "unpublished or out of date" for a network blip; offer a real retry.
    return (
      <>
        <StateCard
          announce icon={<SearchIcon />} title={t('viewerLoadFailedTitle')} body={t('viewerLoadFailedBody')}
          action={<button type="button" className="fp-btn fp-btn--ghost" onClick={() => setLoadAttempt((n) => n + 1)}>{t('common:retry')}</button>}
        />
        {consentLayer}
      </>
    );
  }
  if (state.kind === 'complete') {
    // FN-R2-6 — announced (a SR visitor who finishes hears it), and never a
    // dead end when the operator authored a next step (exactly ONE CTA — the
    // single-CTA thank-you convention).
    return (
      <>
      <StateCard
        announce icon={<CheckIcon />} title={t('viewerCompleteTitle', { name: state.funnelName })} body={t('viewerCompleteBody')}
        action={state.cta ? (
          /^\//.test(state.cta.url)
            ? <a className="fp-btn fp-btn--primary" href={state.cta.url}>{state.cta.label}</a>
            : <a className="fp-btn fp-btn--primary" href={state.cta.url} rel="noopener noreferrer">{state.cta.label}</a>
        ) : undefined}
      />
      {consentLayer}
      </>
    );
  }

  const { payload, step, sections } = state;
  const embedToken = consentTokenFor(orgId);
  const done = step.ix; // steps completed BEFORE this one
  const pct = payload.stepCount > 0 ? Math.round((done / payload.stepCount) * 100) : 0;
  // FN-G1/FN-G3 — a LABELLED stage, not a bare percentage: research is explicit
  // that labelled stages manage time-commitment expectations better, and the
  // step's own `name` was already in the payload and never shown.
  const position = t('viewerStepOf', { n: step.ix + 1, total: payload.stepCount });
  const stageLabel = step.name ? `${position} · ${step.name}` : position;
  const hideContinue = Boolean(step.offer) && MONEY_KINDS.has(step.kind)
    && (step.kind === 'checkout' ? payReturn !== 'slow' : purchase !== null);
  return (
    <div className="u-w-full" ref={stepRef} tabIndex={-1}>
      {/* The progress header leads, so a visitor knows the shape of the
          commitment before reading the step. */}
      <div className="fp-shell funnel-progress">
        <div
          className="funnel-progress__track"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={payload.stepCount}
          aria-valuenow={step.ix + 1}
          aria-valuetext={stageLabel}
          aria-label={t('viewerProgressLabel')}
        >
          <div className="funnel-progress__fill" style={{ inlineSize: `${pct}%` }} />
        </div>
        {/* ONE region: the visible stage label IS the status region, so a step
            change is announced without duplicating the text into a second
            sr-only node a screen reader would then read twice. (VP-R2-0 keeps
            this node MOUNTED across advances — a remounted live region
            announces nothing.) */}
        <p className="funnel-progress__label" role="status">
          <span className="funnel-progress__position">{position}</span>
          {step.name ? <span className="funnel-progress__name">{step.name}</span> : null}
        </p>
      </div>

      {/* FUN-03 — an offer, never a redirect: the entry step stays on screen. */}
      {resumeIx !== null && step.ix === 0 ? (
        <div className="fp-shell u-p-4 u-grid u-gap-2" data-testid="funnel-resume">
          <Notice variant="info">{t('viewerResumeBody', { n: resumeIx + 1, total: payload.stepCount })}</Notice>
          <div className="action-bar">
            <button
              type="button" className="fp-btn fp-btn--primary u-w-auto"
              onClick={() => {
                const to = String(resumeIx);
                setResumeIx(null);
                setSearchParams((prev) => { const nxt = new URLSearchParams(prev); nxt.set('step', to); return nxt; });
              }}
            >
              {t('viewerResumeContinue', { n: resumeIx + 1 })}
            </button>
            <button type="button" className="fp-btn fp-btn--ghost u-w-auto" onClick={() => { clearPlace(orgId, slug); setResumeIx(null); forgetKeptPlace(); }}>
              {t('viewerResumeRestart')}
            </button>
            {/* ADR 0559 (A1) — only on a funnel the operator opted in. The link is the
                plain step URL: no token, no expiry, nothing from the visitor's answers. */}
            {payload.funnel.resumeLinks === true ? (
              <button
                type="button" className="fp-btn fp-btn--ghost u-w-auto" data-testid="funnel-resume-copy"
                onClick={() => { void copyToClipboard(resumeLinkUrl(window.location.origin, location.pathname, resumeIx), t('viewerResumeLinkCopied')); }}
              >
                {t('viewerResumeCopyLink')}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      <FormEmbedProvider value={{
        orgId,
        ...(step.formContext ? { context: { ...step.formContext, ...(vk ? { visitor: vk } : {}) } } : {}),
        // ADR 0860 D3 (architect B1) — the token rides the submit body, never `context`
        // (which is persisted), so the attribution sink decides like the routes do.
        ...(vk && embedToken ? { consentToken: embedToken } : {}),
        // FORM-FUNNEL-1 — hand the id straight through: the server decides
        // whether this submission earns a completion event.
        onSubmitted: (submissionId) => { void advance(step.stepId, submissionId); },
        // FORM-UX-4 (ADR 0584) — a step whose form is deleted, unpublished or
        // toggled off used to render NOTHING under an intact heading, and since
        // this funnel advances ONLY via `onSubmitted`, that step was a dead end
        // with no exit — the gate-with-no-exit shape. The visitor is now told
        // what happened AND given the way forward, because a step nobody can
        // complete must not be a step nobody can leave.
        renderUnavailable: () => (
          <div className="u-grid u-gap-2 u-justify-start">
            <Notice variant="info">{t('viewerFormUnavailable')}</Notice>
            <button type="button" className="fp-btn fp-btn--primary u-w-auto" onClick={() => { void advance(step.stepId); }}>
              {t('viewerFormUnavailableContinue')}
            </button>
          </div>
        ),
      }}>
        <RenderSections sections={sections} mode="public" />
      </FormEmbedProvider>

      {/* ADR 0948 P2c — the money steps. */}
      {step.kind === 'checkout' && payReturn === 'waiting' ? (
        <div className="fp-shell u-p-4"><Notice variant="info">{t('offerConfirmingPayment')}</Notice></div>
      ) : step.kind === 'checkout' && payReturn === 'slow' ? (
        <div className="fp-shell u-p-4"><Notice variant="info">{t('offerPaymentSlow')}</Notice></div>
      ) : step.kind === 'checkout' && step.offer && step.formContext ? (
        <>
          {payReturn === 'canceled' ? <div className="fp-shell u-p-4"><Notice variant="warning">{t('offerPaymentCanceled')}</Notice></div> : null}
          <FunnelCheckoutPanel
            orgId={orgId} funnelId={step.formContext.funnelId} stepId={step.stepId} offer={step.offer}
            onDemoDone={() => { void advance(step.stepId); }}
          />
        </>
      ) : null}
      {(step.kind === 'upsell' || step.kind === 'downsell') && step.offer && step.formContext && purchase ? (
        <FunnelOneClickPanel
          key={step.stepId}
          orgId={orgId} funnelId={step.formContext.funnelId} stepId={step.stepId} offer={step.offer} purchase={purchase}
          onDecided={() => { void advance(step.stepId); }}
        />
      ) : null}

      {/* FN-G4 — a failed advance keeps the step on screen and says so. */}
      {advanceFailed ? (
        <div className="fp-shell u-p-4">
          <Notice variant="error">{t('viewerAdvanceFailed')}</Notice>
        </div>
      ) : null}

      {/* Back stays ENABLED during an advance — the navGen guard makes a
          mid-flight Back win; disabling it would trap the visitor behind a
          hanging page read (R2R F1's test caught exactly this). */}
      <div className="fp-shell funnel-nav u-p-4">
        {step.ix > 0 ? (
          <button type="button" className="fp-btn fp-btn--ghost" onClick={() => goBack(step.ix - 1)}>
            <ArrowLeftIcon size={16} /> {t('viewerBack')}
          </button>
        ) : <span />}
        {/* FN-R2-7 — the primary control stays MOUNTED while advancing (the
            old Notice swap dropped keyboard focus mid-activation and shifted
            the layout). */}
        {/* ADR 0948 P2c — a money step moves on through its own panel (pay, accept or
            decline), never a bare Continue that would skip the purchase. A slow
            payment confirmation still offers the way on. */}
        {hideContinue ? <span /> : (
          <button
            type="button" className="fp-btn fp-btn--primary" disabled={advancing} aria-busy={advancing}
            onClick={() => { void advance(step.stepId); }}
          >
            {advancing ? t('viewerAdvancing') : advanceFailed ? t('viewerRetry') : t('viewerContinue')}
          </button>
        )}
      </div>
      {/* Outside the step's form context: a pop-up's submission is not the step's. */}
      <Suspense fallback={null}><FormDisplays key={step.stepId} orgId={orgId} page={step.pageSlug} place={step.kind} /></Suspense>
      {/* ADR 0860 D6 — this surface uses a visitor key, so it carries the choice. */}
      {consentLayer}
    </div>
  );
}
