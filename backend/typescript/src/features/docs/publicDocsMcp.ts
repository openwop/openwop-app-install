/**
 * ADR 0557 (REVISED 2026-12-19) — `docs_search` / `docs_get` for ANONYMOUS MCP
 * callers, over the PUBLIC docs only.
 *
 * The tenant comes from the RESOURCE, never the caller (ADR 0557 § "The tenant
 * question IS the design"): the public site org (`OPENWOP_PUBLIC_SITE_ORG_ID`,
 * the org the `/llms.txt` and `/docs` doors serve), resolved through
 * `publicDocsTenant` — the public docs lane's ONE serve gate, shared with the
 * crawler doors, the nav read, `llms.txt` and the sitemap (ADR 1057 D1). So
 * "public" here means exactly what it means on the anonymous HTTP lane: the site
 * org exists, the `docs` toggle is on for its tenant, the owner has not lapsed,
 * and the page is PUBLISHED in the `docs` collection of THAT org. A draft, a
 * non-docs page, a docs page in another org of the same tenant, and anything in
 * another tenant are all unreachable.
 *
 * The reads are the tenant surface's own (`searchDocs` / `getDoc`), narrowed to
 * the site org, so the two lanes cannot disagree about what a doc is. Names,
 * descriptions and schemas come from the SSoT (`DOCS_MCP_TOOLS`), so the
 * anonymous tools are the SAME tools, not look-alikes.
 */
import { publicDocsTenant } from '../../host/publicDocsLane.js';
import { registerAnonymousMcpTool } from '../../host/mcpAnonymousTools.js';
import type { SubjectCaller } from '../../host/subjectAccess.js';
import { DOCS_MCP_TOOLS } from './docsMcpSchemas.js';
import { docsReadScope, getDoc, searchDocs, type DocsReadScope } from './surface.js';

/** No acting user: the anonymous lane reads as the site, never as a person. */
const ANONYMOUS_CALLER: SubjectCaller = {};

/** The configured public site org, or null when this host has none. */
function publicSiteOrg(): string | null {
  return process.env.OPENWOP_PUBLIC_SITE_ORG_ID?.trim() || null;
}

/** The public docs read scope, or null when the public lane is closed. */
export async function publicDocsReadScope(): Promise<DocsReadScope | null> {
  const siteOrg = publicSiteOrg();
  if (!siteOrg) return null;
  const tenantId = await publicDocsTenant(siteOrg);
  if (!tenantId) return null;
  return docsReadScope(tenantId, ANONYMOUS_CALLER, siteOrg);
}

async function laneOpen(): Promise<boolean> {
  const siteOrg = publicSiteOrg();
  return siteOrg ? (await publicDocsTenant(siteOrg)) !== null : false;
}

const READS: Record<string, (scope: DocsReadScope, args: Record<string, unknown>) => Promise<unknown>> = {
  docs_search: searchDocs,
  docs_get: getDoc,
};

/** Register both docs tools on the anonymous MCP lane (boot, from `feature.ts`). */
export function registerPublicDocsMcpTools(): void {
  for (const spec of DOCS_MCP_TOOLS) {
    const read = READS[spec.name];
    if (!read) throw new Error(`ADR 0557: no public read for docs MCP tool '${spec.name}'.`);
    registerAnonymousMcpTool({
      name: spec.name,
      description: spec.description,
      inputSchema: spec.inputSchema,
      available: laneOpen,
      call: async (args) => {
        // Re-resolved per call: the toggle or the site org can change between
        // the list and the call, and a closed lane answers empty, never stale.
        const scope = await publicDocsReadScope();
        if (!scope) return spec.name === 'docs_get' ? { doc: null } : { hits: [] };
        return read(scope, args);
      },
    });
  }
}
