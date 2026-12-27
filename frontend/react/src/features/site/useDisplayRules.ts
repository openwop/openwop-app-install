/**
 * Runs `displayRules.ts` against a real page: the clock, the scroll position, the
 * pointer, and what else has the visitor's attention. It knows nothing about what an
 * overlay holds, so any on-page message can use it (ADR-1324 D2).
 *
 * Mount it once per page VIEW (key it by page), so "once per view" and the first five
 * seconds start again on the next page.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { displayToOffer, displayToOpen, placeAllowsDisplays, type DisplayRule } from './displayRules.js';
import { readDisplayMemory, rememberDisplay } from './displayMemory.js';
import { useVisitorConsent } from './useVisitorConsent.js';

const TICK_MS = 1000;
const TYPING = 'input, textarea, select, [contenteditable=""], [contenteditable="true"]';
/** The consent banner's region (`VisitorConsentBanner`); nothing opens beside it. */
const CONSENT_REGION = '.visitor-consent';

function scrolledPercent(): number {
  const el = document.documentElement;
  const room = el.scrollHeight - window.innerHeight;
  // A page that fits the window has been seen to its end.
  return room <= 0 ? 100 : Math.min(100, Math.round((window.scrollY / room) * 100));
}
const hasMouse = (): boolean => typeof window.matchMedia === 'function' && window.matchMedia('(hover: hover) and (pointer: fine)').matches;
const consentOpen = (): boolean => document.querySelector(CONSENT_REGION) !== null;
const busy = (): boolean => consentOpen() || document.hidden
  || document.querySelector('[aria-modal="true"], dialog[open]') !== null
  || (document.activeElement?.matches(TYPING) ?? false);

export interface DisplayRun<R extends DisplayRule> {
  /** What is open now, and whether the visitor asked for it. */
  open: { rule: R; asked: boolean } | null;
  /** The display whose button belongs on the page now. */
  offer: (R & { trigger: { kind: 'button'; label: string } }) | null;
  ask: (rule: R) => void;
  close: () => void;
  /** The visitor did what the open display asks; it never opens again here. */
  done: () => void;
}

export function useDisplayRules<R extends DisplayRule>(orgId: string, place: string, rules: readonly R[]): DisplayRun<R> {
  // Until the consent question is settled the banner may still appear.
  const { regime, choice } = useVisitorConsent(orgId);
  const settled = regime !== undefined || choice !== null;
  const arrivedAt = useRef(Date.now());
  const furthest = useRef(0);
  const shownThisView = useRef(false);
  const [open, setOpen] = useState<DisplayRun<R>['open']>(null);
  const [offer, setOffer] = useState<DisplayRun<R>['offer']>(null);
  const openRef = useRef(open);
  openRef.current = open;

  const show = useCallback((rule: R, asked: boolean): void => {
    shownThisView.current = true;
    rememberDisplay(orgId, rule.displayId, { shownAt: Date.now() }, Date.now());
    setOpen({ rule, asked });
  }, [orgId]);

  useEffect(() => {
    if (!settled || rules.length === 0 || !placeAllowsDisplays(place)) { setOffer(null); return; }
    const look = (leaving: boolean): void => {
      const now = Date.now();
      furthest.current = Math.max(furthest.current, scrolledPercent());
      if (openRef.current) {
        // The visitor reopened the privacy choices from the footer: give way to them.
        if (consentOpen()) setOpen(null);
        return;
      }
      const { seen, returning } = readDisplayMemory(orgId, now);
      const next = displayToOffer(rules, { place, returning, seen });
      const visible = consentOpen() ? null : next;
      setOffer((cur) => (cur?.displayId === visible?.displayId ? cur : visible));
      const rule = displayToOpen(rules, {
        place, now, arrivedAt: arrivedAt.current, scrolledPercent: furthest.current, leaving, hasMouse: hasMouse(),
        busy: busy(), returning, shownThisView: shownThisView.current, seen,
      });
      if (rule) show(rule, false);
    };
    const tick = (): void => look(false);
    const onScroll = (): void => { furthest.current = Math.max(furthest.current, scrolledPercent()); };
    // Only the top edge: that is where the tabs, the address bar and Back are.
    const onOut = (e: MouseEvent): void => { if (e.relatedTarget === null && e.clientY <= 0) look(true); };
    tick();
    const timer = window.setInterval(tick, TICK_MS);
    window.addEventListener('scroll', onScroll, { passive: true });
    document.addEventListener('mouseout', onOut);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('scroll', onScroll);
      document.removeEventListener('mouseout', onOut);
    };
  }, [orgId, place, rules, settled, show]);

  const close = useCallback((): void => setOpen(null), []);
  const ask = useCallback((rule: R): void => show(rule, true), [show]);
  const done = useCallback((): void => {
    const cur = openRef.current;
    if (!cur) return;
    rememberDisplay(orgId, cur.rule.displayId, { doneAt: Date.now() }, Date.now());
    setOffer((o) => (o?.displayId === cur.rule.displayId ? null : o)); // its button goes too
  }, [orgId]);
  return { open, offer, ask, close, done };
}
