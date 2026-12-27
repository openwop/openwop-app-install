/**
 * ADR 1362 D6 — page tests on a customer's own domain. The server draws the page, so
 * the visitor's key has to arrive WITH the page request: after an analytics yes it is
 * copied into the first-party cookie `owp_vk`, with the consent token that proves the
 * yes. It is removed on a refusal or a withdrawal; once no test runs the server removes
 * it, so it exists only while something reads it. The first view before consent is the published page.
 */
import { consentTokenFor } from '../features/site/visitorConsent.js';
import { postEvent } from '../features/site/visitorBeacon.js';

export interface PageTestStamp { experimentId: string; variant: string }

const NAME = 'owp_vk';
/** Longer than a test runs; renewed on every page while one does. */
const MAX_AGE_S = 90 * 24 * 60 * 60;
let counting = false;

/** `ab`: '' ⇒ a test runs, not on this document; else the arm this document shows, as
 *  the server wrote it (JSON). Returns a function that stops the click count. */
export function syncPageTest(orgId: string, vk: string | null, ab: string): () => void {
  if (!vk) {
    document.cookie = `${NAME}=; Path=/; Max-Age=0; Secure; SameSite=Lax`;
    return () => undefined;
  }
  const token = consentTokenFor(orgId);
  document.cookie = `${NAME}=${encodeURIComponent(token ? `${vk}|${token}` : vk)}; Path=/; Max-Age=${MAX_AGE_S}; Secure; SameSite=Lax`;
  if (!ab || counting) return () => undefined;
  const stamp = JSON.parse(ab) as PageTestStamp;
  counting = true;
  // The first click on a main button, once per page: the same goal the app counts.
  const onClick = (e: MouseEvent): void => {
    if (!(e.target instanceof Element) || !e.target.closest('[data-owp-section="hero"] p > a:first-child, [data-owp-section="cta"] p > a:first-child')) return;
    stop();
    postEvent(orgId, vk, { type: 'event', name: 'cta.clicked' }, stamp);
  };
  const stop = (): void => document.removeEventListener('click', onClick, true);
  document.addEventListener('click', onClick, true);
  return stop;
}

/** Test seam: module state is per document. */
export function __resetPageTestForTests(): void { counting = false; }
