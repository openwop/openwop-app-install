/**
 * ADR 1377 item 7 — which page of a site a public address shows. `cms` holds the pages and
 * registers the one look-up at boot; `analytics`, which must not import `cms`, asks through here
 * (the shape of `heatSectionResolver.ts`). The caller has checked `workspace:read` in the
 * organisation, which is also what reading its page list asks for.
 */
import { createLogger } from '../observability/logger.js';

const log = createLogger('host.pageAddressPort');

/** Page id by address, for the addresses that show a page. */
export type PageAddressResolver = (tenantId: string, orgId: string, paths: readonly string[]) => Promise<ReadonlyMap<string, string>>;

let resolver: PageAddressResolver | null = null;
export function registerPageAddressResolver(fn: PageAddressResolver): void { resolver = fn; }

/** Never throws: a report stands without its links when the pages cannot be read, or there is no `cms`. */
export const pagesAtAddresses: PageAddressResolver = async (tenantId, orgId, paths) => {
  if (!resolver || paths.length === 0) return new Map();
  try { return await resolver(tenantId, orgId, paths); } catch (err) {
    log.warn('page_addresses_not_read', { tenantId, orgId, error: err instanceof Error ? err.message : String(err) });
    return new Map();
  }
};
