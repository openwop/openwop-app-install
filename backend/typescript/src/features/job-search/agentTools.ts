/**
 * ADR 0540 matrix row 4 / ADR 0543 P1 — the job-search CHAT tools.
 *
 * Found by the CFP-1 ratchet, which is worth recording. The career agent's pack
 * originally listed `feature.job-search.nodes.*` in its `toolAllowlist` — but
 * those are workflow NODE type ids, not conversational tool ids. A node runs
 * inside a workflow; an agent tool is the chat-time surface, and the two live in
 * different namespaces. An allowlist entry that resolves to nothing is "a lie to
 * the model in every transport", so the ratchet refused it rather than letting
 * the agent advertise tools it could never call.
 *
 * The exemption list exists but is EMPTY BY DESIGN, and its header says growing
 * it signals the seam needs an RFC. Taking it would have been the wrong fix; the
 * right one is that the tools should exist, which ADR 0540's matrix already
 * said and this closes.
 *
 * Two ADR 0308 rules obeyed literally:
 *
 *  - each tool SHARES the access predicate of the route it mirrors, so route and
 *    tool cannot drift about who may read what;
 *  - each fails EMPTY without an acting user rather than falling back to an
 *    ambient tenant, which would read someone else's workspace.
 *
 * Both are READ-ONLY. Applying is bounded by the ADR 0541 grant and publishing
 * by the ADR 0542 D4 gate; a chat tool that could do either would route around
 * an authority object, which is the whole reason those objects exist.
 */
import { registerFeatureAgentTool } from '../../host/agentToolProvider.js';
import { resolveReadOrgScope } from '../../host/agentToolKit.js';
import { JOB_SEARCH_TOGGLE } from './service.js';
import { listListings } from './boards/listing.js';
import { listApplications } from './domain/applications.js';
import { actingUserIds } from '../connections/connectionsService.js';

export const JOB_SEARCH_LISTINGS_TOOL_ID = 'openwop:job-search.listings.read';
export const JOB_SEARCH_APPLICATIONS_TOOL_ID = 'openwop:job-search.applications.read';

export function registerJobSearchAgentTools(): void {
  registerFeatureAgentTool({
    // UNTRUSTED. Every field here — title, company, location — is text a JOB
    // BOARD authored, i.e. the most directly attacker-influenced content in this
    // whole vertical. ADR 0542 D3 screens the worst of it out at ingest, but
    // screening is a filter and fencing is the boundary; treating this as
    // trusted because "we stored it" would confuse provenance with safety.
    contentTrust: 'untrusted', contentOrigin: 'outside',
    effect: 'read',
    def: {
      name: JOB_SEARCH_LISTINGS_TOOL_ID,
      description:
        'List the job postings found across this workspace\'s boards, deduped by content. '
        + 'Returns role, company, location, remote flag and which board it came from. '
        + 'Read-only — this never applies to anything and never publishes anything.',
      inputSchema: {
        type: 'object',
        properties: {
          orgId: { type: 'string', description: 'The organization to read as (needed only when the workspace has several).' },
          limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Max listings to return (default 25).' },
        },
        additionalProperties: false,
      },
    },
    async run(input, scope) {
      // ADR 1036 D8 — the SAME gate the HTTP route applies
      // (`authorizeOrgScope(…, 'workspace:read')`, routes.ts), via its tool-lane
      // twin, as the applications tool below does. This used to check only the
      // toggle and the acting user. Listings are tenant-wide data (one feed per
      // workspace), so the gate proves membership, exactly as on the route —
      // parity, not narrowing.
      const gate = await resolveReadOrgScope(scope, { featureId: JOB_SEARCH_TOGGLE, featureLabel: 'Job search' }, typeof input.orgId === 'string' && input.orgId ? input.orgId : undefined);
      if (gate.kind === 'error') return gate.result;
      if (gate.kind === 'empty') return { content: JSON.stringify({ listings: [], note: gate.note }) };

      const limit = typeof input.limit === 'number' && Number.isFinite(input.limit)
        ? Math.max(1, Math.min(100, Math.floor(input.limit)))
        : 25;
      const rows = (await listListings(scope.tenantId)).slice(0, limit);
      return {
        content: JSON.stringify({
          listings: rows.map((r) => {
            const v = (r.values ?? {}) as Record<string, unknown>;
            return {
              title: v.title ?? '',
              company: v.company_name ?? '',
              location: v.location ?? null,
              remote: v.remote ?? null,
              board: v.source_board ?? null,
            };
          }),
        }),
      };
    },
  });

  registerFeatureAgentTool({
    // UNTRUSTED for the same reason: a deal title is built from a posting's
    // title and company, so board-authored text rides through the CRM record.
    contentTrust: 'untrusted', contentOrigin: 'workspace',
    // ADR 0784: read. the first call's lazy pipeline bootstrap is an empty container, not a user-visible change.
    effect: 'read',
    def: {
      name: JOB_SEARCH_APPLICATIONS_TOOL_ID,
      description:
        'List this workspace\'s job applications and their current pipeline stage. '
        + 'Applications are visible to every member; `mine` is true only for the asking user\'s own. '
        + 'Use it to answer "what have I applied to?" (only `mine`) or "what is waiting on a reply?". '
        + 'Read-only — advancing a stage happens through the workflow surface, not here.',
      inputSchema: {
        type: 'object',
        properties: {
          orgId: { type: 'string', description: 'The organization whose applications to list.' },
        },
        required: ['orgId'],
        additionalProperties: false,
      },
    },
    async run(input, scope) {
      // JOBS-SCOPE-1 — the SAME org gate the HTTP route applies
      // (`authorizeOrgScope(…, 'workspace:read')`, routes.ts), via its tool-lane
      // twin. A tool SHARES its route's access predicate (CLAUDE.md).
      const gate = await resolveReadOrgScope(scope, { featureId: JOB_SEARCH_TOGGLE, featureLabel: 'Job search' }, typeof input.orgId === 'string' && input.orgId ? input.orgId : undefined);
      if (gate.kind === 'error') return gate.result;
      if (gate.kind === 'empty') return { content: JSON.stringify({ applications: [], note: gate.note }) };
      const rows = await listApplications(scope.tenantId, gate.orgId);
      // Every spelling the asking human has here (the run carries `req.userId`,
      // the deal the canonical user id) — raw equality would call nothing mine.
      const me = await actingUserIds(scope.tenantId, scope.actingUserId);
      return {
        content: JSON.stringify({
          applications: rows.map(({ deal }) => ({
            title: deal.title,
            stageId: deal.stageId,
            status: deal.status,
            // Applications are workspace-visible (ADR 0546 / ADR 1036 D10). The
            // model must not present a colleague's as the user's own.
            mine: me.has(deal.createdBy),
          })),
        }),
      };
    },
  });
}
