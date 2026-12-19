/**
 * ADR 0557 (REVISED 2026-12-19) — the anonymous lane of the RFC 0020 inbound
 * MCP mount: a LEAF seam holding the only tools an anonymous caller may reach.
 *
 * WHAT IT IS. The mount refuses an anonymous principal (RFC 0153 §E, H43). The
 * user's revision of ADR 0557 opens ONE narrow exception: anonymous, rate-limited,
 * read-only access to the EXISTING `docs_search` / `docs_get` tools, over PUBLIC
 * docs only. This file owns the "which tools" half of that exception; the route
 * (`routes/mcp.ts`) owns the "when" half and the legacy codec
 * (`mcpServerRouter.ts` `dispatchAnonymous`) owns the wire.
 *
 * WHY A SEAM AND NOT THE REGISTRY. The anonymous lane does NOT go through
 * `mcpServerRegistry` / `mcpSemantics`: those start a workflow RUN per call,
 * and ADR 0557 § "Anonymous access" names anonymous run-minting as the abuse
 * surface to avoid. An anonymous tool here is a direct, read-only function the
 * owning feature registers (the `llmsTxtAnswers` leaf-seam pattern: the host
 * never imports the docs feature). No run row, no event log, no model call.
 *
 * THE ALLOWLIST IS THE GUARD. `ANONYMOUS_MCP_TOOL_ALLOWLIST` is a closed,
 * reviewed set. A registration outside it THROWS at boot, and the enumeration
 * re-checks it, so a feature cannot widen the anonymous lane by registering a
 * second tool: widening it is an edit to this constant, which is a reviewed
 * change to an auth surface.
 *
 * OFF BY DEFAULT. `OPENWOP_MCP_ANON_DOCS_ENABLED=true` is the operator switch
 * (default unset ⇒ off, so a fresh install's mount behaves exactly as before).
 * Each tool also answers `available()`, which the docs feature backs with the
 * public docs lane's own gate (`publicDocsTenant`: the site org exists, the
 * `docs` toggle is on for its tenant, the owner has not lapsed). With nothing
 * available the lane is CLOSED and the mount refuses the anonymous caller
 * exactly as it did before this ADR.
 */

/** The ONLY tools an anonymous MCP caller may list or call (ADR 0557 revision). */
export const ANONYMOUS_MCP_TOOL_ALLOWLIST: ReadonlySet<string> = new Set(['docs_search', 'docs_get']);

export interface AnonymousMcpTool {
  name: string;
  description: string;
  inputSchema: { type: 'object'; properties: Record<string, unknown>; required?: string[] };
  /** Is the tool's public resource open right now (feature toggle, site config)? */
  available(): Promise<boolean>;
  /** Read-only. Arguments are schema-validated by the lane before this runs. */
  call(args: Record<string, unknown>): Promise<unknown>;
}

const tools = new Map<string, AnonymousMcpTool>();

/** The owning feature registers at boot. Registering a name again replaces it;
 *  a name outside the allowlist is a boot-time error, never a silent widening. */
export function registerAnonymousMcpTool(tool: AnonymousMcpTool): void {
  if (!ANONYMOUS_MCP_TOOL_ALLOWLIST.has(tool.name)) {
    throw new Error(`ADR 0557: '${tool.name}' is not on the anonymous MCP allowlist; anonymous callers may reach only ${[...ANONYMOUS_MCP_TOOL_ALLOWLIST].join(', ')}.`);
  }
  tools.set(tool.name, tool);
}

/** The operator switch. Default OFF. */
export function anonymousMcpDocsEnabled(): boolean {
  return process.env.OPENWOP_MCP_ANON_DOCS_ENABLED === 'true';
}

/** The tools an anonymous caller may reach right now, sorted by name. Empty when
 *  the switch is off or no tool's resource is open, which CLOSES the lane. A
 *  failing `available()` reads as closed (fail closed). */
export async function anonymousMcpTools(): Promise<AnonymousMcpTool[]> {
  if (!anonymousMcpDocsEnabled()) return [];
  const out: AnonymousMcpTool[] = [];
  for (const tool of tools.values()) {
    if (!ANONYMOUS_MCP_TOOL_ALLOWLIST.has(tool.name)) continue;
    let open = false;
    try { open = await tool.available(); } catch { open = false; }
    if (open) out.push(tool);
  }
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** The lane-level bound on any string argument. The tools' own schemas carry no
 *  length limit (authenticated behaviour is unchanged), and an anonymous query
 *  reaches a retrieval index, so the anonymous lane bounds it here. */
export const ANONYMOUS_MCP_MAX_STRING_ARG = 512;
