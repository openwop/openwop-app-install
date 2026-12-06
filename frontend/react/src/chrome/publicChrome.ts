/**
 * #6288 — a feature-declared public chrome (ADR 0630 note of 2026-11-27).
 *
 * A white-label that sells under each customer's own name needs some public
 * pages (capability-token pages such as `/sign/:token`, `/shared/:token`,
 * `/f/:formId`, or a feature's own `publicRoutes`) to drop the product's
 * marketing chrome: the menu, the primary nav, Pricing, the wordmark and the
 * link home. A feature declares that through `FrontendFeature.publicChrome`,
 * read through the registry like `publicRoutes`, so `PublicShell` never imports
 * a feature: `App.tsx` resolves the declaration and passes it in.
 *
 * What a declaration can replace: the header's contents and the grouped footer.
 * What it cannot: the skip link, `<main>`, the error boundary, confirm, toasts,
 * the live region, the page-action slots, and the legal row (the privacy link
 * and, where the brand links it, "Privacy choices"), which `PublicShell` always
 * renders after a declared footer.
 *
 * Keep `Header` and `Footer` `lazy(...)`: the declaration ships in the entry
 * chunk, and `PublicShell` renders them inside a `<Suspense>`.
 */
import type { ComponentType } from 'react';

export interface PublicChrome {
  /** A pure pathname test. The first declaration that matches wins. */
  match: (pathname: string) => boolean;
  /** Replaces the header's contents, inside `<header className="public-shell-header">`. */
  Header?: ComponentType;
  /** Replaces the footer's contents, inside `<footer className="app-footer">`; the legal row follows it there. */
  Footer?: ComponentType;
}

/** The first declaration whose `match` accepts `pathname`, or `null`. */
export function resolvePublicChrome(declared: readonly PublicChrome[], pathname: string): PublicChrome | null {
  return declared.find((c) => c.match(pathname)) ?? null;
}

/**
 * The probe paths that two or more declarations both claim. "First match wins"
 * would silently pick one, so the overlap test fails on any of these. It
 * compares declarations only with each other, never with the app's own routes:
 * claiming `/sign/…` is the point of the slot.
 */
export function publicChromeOverlaps(declared: readonly PublicChrome[], probes: readonly string[]): string[] {
  return probes.filter((p) => declared.filter((c) => c.match(p)).length > 1);
}
