/**
 * ADR 1289 D5 — origins a feature adds to ONE bound site's prerender CSP.
 *
 * The prerender CSP (ADR 1015 D7) admits only same-origin script, so CMS content
 * can never add script beside the site runtime. A feature that loads a third-party
 * tag from that runtime (campaign-connectors: Google's tag, after the visitor's
 * advertising yes) registers here, and answers per site. Publishing asks only when
 * it injects the runtime; every other prerender response keeps the base policy.
 *
 * Every origin is checked against a strict https-origin shape before it reaches a
 * header, so a provider bug cannot widen the policy to a keyword or a scheme.
 */
import { createLogger } from '../observability/logger.js';

const log = createLogger('host.site-script-origins');

export interface SiteScriptOrigins {
  /** Added to `script-src`. */
  script: readonly string[];
  /** Added to `connect-src`. */
  connect: readonly string[];
}

export type SiteScriptOriginsProvider = (tenantId: string, orgId: string) => Promise<SiteScriptOrigins | null>;

const providers = new Map<string, SiteScriptOriginsProvider>();

/** Register (or replace) one provider by name. */
export function registerSiteScriptOrigins(name: string, fn: SiteScriptOriginsProvider): void {
  providers.set(name, fn);
}

/** `https://host` or `https://*.host`, nothing else (no path, port, keyword or scheme). */
const ORIGIN_RE = /^https:\/\/(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$/;

/** The origins every provider adds for this site, de-duplicated. A provider that
 *  throws, or returns a malformed origin, adds nothing (the policy stays shut). */
export async function siteScriptOriginsFor(tenantId: string, orgId: string): Promise<SiteScriptOrigins> {
  const script = new Set<string>();
  const connect = new Set<string>();
  for (const [name, fn] of providers) {
    let got: SiteScriptOrigins | null;
    try { got = await fn(tenantId, orgId); } catch (err) {
      log.warn('site_script_origins_failed', { provider: name, error: err instanceof Error ? err.name : 'unknown' });
      continue;
    }
    if (!got) continue;
    const all = [...got.script, ...got.connect];
    if (!all.every((o) => ORIGIN_RE.test(o))) {
      log.warn('site_script_origins_refused', { provider: name });
      continue;
    }
    got.script.forEach((o) => script.add(o));
    got.connect.forEach((o) => connect.add(o));
  }
  return { script: [...script], connect: [...connect] };
}

