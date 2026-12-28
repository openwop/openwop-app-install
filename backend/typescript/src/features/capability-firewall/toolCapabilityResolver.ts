/**
 * ADR 0135 Phase 2 — classify a tool name → its capability descriptor.
 *
 * Builtin agent tools don't carry RFC 0078 `safetyTier`/`egress` on their `def` (only
 * MCP-exposed tools do), and the schema MANDATES the host assign `safetyTier` explicitly.
 * So the host classifies its builtin namespaces here. An UNKNOWN tool returns `null`; the
 * firewall then applies the tenant's `unknownToolPolicy`, which DEFAULTS to
 * `treat-as-risky` (CGOV-1, fail-CLOSED) — an un-classed tool is conservatively treated as
 * egress-capable so a coverage gap here can't silently bypass a configured rule. Keep this
 * table current to reduce false positives (a genuine read-only tool left un-classed would
 * over-fire as risky); the `capability-firewall-classification.test.ts` drift guard asserts
 * the known egress namespaces stay classified.
 *
 * @see docs/adr/0135-capability-firewall.md
 */
import { builtinAgentTool } from '../../host/agentToolProvider.js';
import type { ToolCapabilityDescriptor } from './types.js';

/** Ordered namespace → descriptor classification. First prefix match wins. */
const CLASSIFICATION: ReadonlyArray<readonly [string, ToolCapabilityDescriptor]> = [
  // Reads of external/connected data (web research, KB, HTTP fetch) — sourced data.
  ['openwop:ai.research', { safetyTier: 'read', egress: 'safe-fetch' }],
  ['openwop:knowledge', { safetyTier: 'read', egress: 'none' }],
  ['core.openwop.http', { safetyTier: 'read', egress: 'safe-fetch' }],
  // CHAN-F16 (user decision 2026-11-10, "fix the prefix") — the row above is a NODE id,
  // so it never matched the agent tool `openwop:core.openwop.http.fetch`, which therefore
  // fell to the treat-as-risky fallback (write / host-mediated). Classified as the node
  // is. Deliberately the EXACT tool id, not the `openwop:core.openwop.http` prefix: the
  // http pack also projects two pure nodes as tools (`idempotency-key`, `webhook-verify`)
  // that were never reviewed here. This RELAXES tenant rules that matched the fallback
  // class (a read-then-egress rule keyed on `host-mediated` no longer fires on it); a
  // rule keyed on `safe-fetch` now does. Safe mode still asks for it by NAME
  // (`SENSITIVE_APPROVAL_TOOLS`), and narrow channel turns still exclude it.
  ['openwop:core.openwop.http.fetch', { safetyTier: 'read', egress: 'safe-fetch' }],
  // Off-host SENDS (the egress side of an exfil combination).
  ['core.openwop.integration.email-send', { safetyTier: 'write', egress: 'host-mediated', scopes: ['workspace:write'] }],
  ['core.openwop.integration.slack-message', { safetyTier: 'write', egress: 'host-mediated', scopes: ['workspace:write'] }],
  ['core.openwop.integration.sms-send', { safetyTier: 'write', egress: 'host-mediated', scopes: ['workspace:write'] }],
  ['core.openwop.integration.notification-push', { safetyTier: 'write', egress: 'host-mediated' }],
  ['core.openwop.integration', { safetyTier: 'write', egress: 'host-mediated' }],
  // Off-host messaging / agent-to-agent — sends that leave the host (egress side).
  ['core.openwop.messaging', { safetyTier: 'write', egress: 'host-mediated' }],
  ['core.openwop.a2a', { safetyTier: 'write', egress: 'host-mediated' }],
  // External tool servers — conservatively a write that may egress off-host.
  ['core.openwop.mcp', { safetyTier: 'write', egress: 'host-mediated' }],
  // ADR 0834 D7 — the FIRST agent tool id in this table. Every row above is a NODE id no
  // agent tool can carry, so the safe-mode egress CLASS gate guarded an empty population
  // on every agent lane and its witness could not fail. This tool POSTs model-supplied
  // records to a peer host. The classes equal the treat-as-risky fallback it already got,
  // so no tenant rule loses coverage (under `skip` it now gains it).
  ['openwop:destination-sync.run', { safetyTier: 'write', egress: 'host-mediated' }],
  // ADR 1099 D5 — the client-project tools a collaborator turn may call. Reads of the one
  // resource the grant names, scoped by the host from the grant (never model input), no
  // egress. Proposals (P3) are held as approvals, so they write nothing at call time.
  ['openwop:client.project', { safetyTier: 'read', egress: 'none' }],
];

/** Resolve a tool name to its capability descriptor, or null when unclassified. */
export function resolveToolCapability(toolName: string): ToolCapabilityDescriptor | null {
  for (const [prefix, d] of CLASSIFICATION) {
    if (toolName === prefix || toolName.startsWith(`${prefix}.`)) return d;
  }
  return null; // un-classed → firewall skips it (logged by the caller)
}

/** Issue 7459 — the message effect a tool declares on its registration. Apart from the
 *  table above on purpose: a row there also decides egress, so adding one to give a tool
 *  its effect would change which existing rules match it. */
export function resolveMessageEffect(toolName: string): 'draft' | 'send' | undefined {
  return builtinAgentTool(toolName)?.outboundMessage;
}
