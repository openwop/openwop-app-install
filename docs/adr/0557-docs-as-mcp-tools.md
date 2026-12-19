# ADR 0557 — Public docs as MCP tools on the RFC 0020 inbound mount

Status: implemented (revised scope), 2026-12-19, #7030: anonymous, rate-limited, read-only `docs_search` / `docs_get` over PUBLIC docs only. Off unless `OPENWOP_MCP_ANON_DOCS_ENABLED=true`.

> **DECIDED 2026-12-19 (user, release manager session 76):** revise, then accept and build. **The revision:** the server gives anonymous, rate-limited, read-only access to the EXISTING `docs_search` and `docs_get` tools, over PUBLIC docs only. No new tools, no write paths, and no non-public docs on the anonymous lane. Where the text below goes further than that, this note wins.
>
> Prior Status lines, kept for the record: Proposed; then "Accepted (revised 2026-12-19): anonymous, rate-limited, read-only `docs_search` / `docs_get` over PUBLIC docs only".

Date: 2026-08-13
Implemented: 2026-12-19. **Status is now `implemented`**: the revision is built as recorded in "REVISED 2026-12-19 (user, release manager session 76)" at the end of this file. (The two lines were folded into the single `Status: implemented` line above on 2026-12-19, after #7022 and #7030 both landed.)
Origin: UX_UPGRADE-docs round 3 (/feature-refinement over the 2026-08-07
competitive refresh) — "Docs MCP servers are standard (Mintlify `<site>/mcp`,
Stripe `mcp.stripe.com`, GitBook MCP + one-click connectors)"; agent traffic
exceeded human traffic on Mintlify-hosted docs in July 2026.

## Decision (proposed)

Expose the PUBLIC product docs as MCP tools on the host's EXISTING RFC 0020
inbound MCP server mount, as an **extension of the `docs` feature** (toggle id
`docs` unchanged; a `docs.mcp` SUB-toggle gates the new surface, the ADR 0424
`app-builder.deploy` sub-toggle precedent). Two read-only tools, following the
ADR 0087 notebooks-as-MCP-tools shape verbatim (expose-tool 2-node workflows;
`docs.mcp.` workflowId prefix):

- `docs-list` — the ordered nav projection (slug, title, group, updatedAt) the
  sidebar renders; backed by the same `docsService` nav read.
- `docs-get-markdown` — one doc as markdown; backed by **publishing's
  `pageMarkdown`** (`sectionMarkdown.ts`, behind `publishing/routes.ts:92`) —
  the single owner of the markdown projection. COMPOSED, never forked; its
  full-SECTION_TYPES coverage gate keeps protecting this consumer for free.

## The tenant question IS the design

Docs are public, so the tempting default — resolve the tenant from the CALLER —
is the wrong subject (the invitations R2 lesson: gating an unauthenticated
surface on the caller's tenant resolves 'default' and serves the wrong data).
**The tenant comes from the RESOURCE**: the public-site org
(`OPENWOP_PUBLIC_SITE_ORG_ID`), exactly as the root `llms.txt` door resolves it
(docs R2 / ADR 0392 correction). The tools serve PUBLISHED docs of that one org,
for any caller the gate admits — never the caller's tenant's drafts.

## Anonymous access — the open question, framed

`isToolAllowed` (`mcpServerRegistry.ts:171`) already supports ungated tools:
absent `mcpRequiresAuth`/`mcpFeatureToggle` metadata ⇒ allowed for anyone. So
anonymity is a POLICY choice, not new machinery. The cases:

- **For anon-allowed**: the same content is already anonymous over HTTP
  (`/docs`, the `.md` door, `llms.txt`) — an authed-only MCP door protects
  nothing and breaks the Mintlify/Stripe parity the market row cites (both are
  unauthenticated).
- **Against**: the MCP mount creates RUNS (`insertRunWithStartContext`), and
  every leader's public MCP is backed by purpose-built serving, not a workflow
  engine. Anonymous callers minting runs is an abuse surface HTTP GET is not
  (run-creation rate limits are tighter than read limits, but per-IP anon runs
  need a cap review before this ships).

**Proposed resolution** (open until an operator decision): ship Phase 1
authed-only (metadata `mcpRequiresAuth` + `mcpFeatureToggle: 'docs.mcp'`,
byte-identical to the notebooks gate), and open anonymity in a Phase 2 ONLY
with a per-IP anon-run budget measured and enforced on the MCP mount. The
market-parity claim stays UNADVERTISED until Phase 2 (capability honesty —
never advertise what the gate refuses).

## Boundaries audit (Step 3, verified)

- RFC 0020 mount EXISTS (`host/mcpServerRouter.ts` — tools/resources/prompts
  dispatch, untrusted-boundary propagation, schema validation before run
  start). This rides an **Accepted RFC → NO new RFC** (Step 5 verdict).
- ADR 0087 precedent EXISTS end-to-end (`notebooks/mcpToolsWorkflows.ts`:
  expose-tool manifests, prefix gating in router + `/v1/tools`).
- Markdown projection: single owner is publishing (`sectionMarkdown.ts` +
  `pageMarkdown`); the R2 coverage gate (full SECTION_TYPES) transfers.
- Nav projection: single owner is `docsService` (feature.docs).
- No route collision (no new HTTP routes; the mount is existing).
- Capability honesty: nothing advertised until the phase that honors it.

## Evaluation matrix (rows that bind)

1 Feature-package: extension of `docs` (new `docs/mcpToolsWorkflows.ts`), no
core edits. 2 Toggle: `docs` unchanged + `docs.mcp` sub-toggle default OFF.
3 ctx surface: none new (the tools ride workflows, not `ctx.docs`). 4 Node
pack: NONE new — the backing nodes are the 2-node expose workflows per ADR 0087
(registered from the feature, not a builtin pack; chains-or-stacks doctrine
untouched). 5 Envelopes: none. 6 Agent pack: none (this is an EXTERNAL-agent
surface; internal agents already read docs via chat tools). 7 Public surface:
no new HTTP paths; tenant from the RESOURCE (public-site org). 8 RBAC:
read-only tools; Phase-1 gate = authed + `docs.mcp`. 9 Replay: runs are
read-only and replay-safe (ADR 0087 property, inherited). 10 Frontend: none in
Phase 1; a Phase-2 "Connect your agent" affordance on `/docs` is deferred.

## Alternatives weighed

- **A raw HTTP `<site>/mcp` serving endpoint** (what Mintlify does) — rejected:
  a second MCP implementation beside the RFC 0020 mount duplicates dispatch,
  trust-boundary, and schema-validation machinery the host already owns.
- **Docs as MCP RESOURCES (`resources/read`) instead of tools** — viable and
  cheaper for agents; deferred to Phase 2 alongside anonymity (resources
  enumerate the whole nav per list call; the tool shape matches ADR 0087 and
  ships with proven gating today).
- **Do nothing** — rejected by the market row, but honestly restated: this is
  parity infrastructure for agent consumers, not a human-UX gap; it should not
  jump the queue ahead of human-facing defects.

## Phased plan

| Phase | Scope | Verify |
|---|---|---|
| P1 | `docs/mcpToolsWorkflows.ts` (2 tools, authed + `docs.mcp` gate); registered from `feature.ts`; tests mirroring `notebooks-as-mcp` (gate on/off, anon refused, content = the HTTP projections byte-for-byte) | vitest + the ADR 0087 gate tests as template |
| P2 | Anonymity decision (operator) + per-IP anon-run budget on the mount + resources/read shape + `/docs` connect affordance + THEN advertise | budget measured before enforced (ADR 0504 lesson) |

## Open questions

- [ ] Phase-2 anonymity: operator decision + the anon-run budget number.
- [ ] Should `docs-get-markdown` accept a locale (the RFC 0103 negotiation the
      HTTP door performs)? Phase 1 serves base-locale only; stated in the tool
      description so a model does not assume localization.
- [ ] MCP mount rate limits for authed callers — present but not docs-tuned.

## PRD-vs-architecture corrections

The market row implies "an MCP server" as a standalone endpoint; expressed here
as workflows on the EXISTING mount (composition over a parallel server). The
row's implicit anonymity is split into a phase behind an explicit budget rather
than assumed.

## REVISED 2026-12-19 (user, release manager session 76)

> **The user's decision, verbatim (ADR triage, `DECISIONS.md` row 0557):**
> "REVISE to anonymous, rate-limited, read-only access to existing
> docs_search/docs_get for PUBLIC docs only; then accept + build".
>
> The text above is kept as the reasoning trail. Where it disagrees with this
> section, this section wins. What changed against the Proposed text:
>
> - **No new tools.** The Proposed `docs-list` / `docs-get-markdown` pair and
>   the `docs.mcp` sub-toggle are dropped. The anonymous lane serves the
>   EXISTING ADR 0392 P3 tools, `docs_search` and `docs_get`, with the same
>   names, descriptions and `inputSchema` (`DOCS_MCP_TOOLS` is still the one
>   source). The optional `docs_list` navigation tool was skipped for the same
>   reason: the decision says "existing" tools.
> - **Anonymity is decided, not deferred to a Phase 2.** Anonymous callers are
>   admitted, behind an operator switch, a per-IP budget and the public docs
>   gate. Authenticated callers keep the ADR 0392 lane unchanged.
> - **The anonymous lane mints NO runs.** The "Against" case above (anonymous
>   callers creating workflow runs) is answered by not creating any: an
>   anonymous `tools/call` is a direct read, not an expose-tool run.

### The decision as built

1. **Who.** Only a caller the mount would otherwise refuse as anonymous (no
   principal, or a host-minted `anon:` session while `anonymousActor` is not
   advertised and the test seam is off). Every other caller takes today's path
   byte-for-byte: authenticated principals, the test seam, and a host that
   advertises RFC 0132 `anonymousActor`.
2. **What.** A closed method set: `initialize` (advertising `tools` only),
   `ping`, `tools/list`, `tools/call`. `tools/list` shows exactly
   `docs_get` + `docs_search`; every other tool name and every other method
   (resources, prompts, sampling, elicitation, logging, completion) is refused.
   The allowlist is a closed constant, `ANONYMOUS_MCP_TOOL_ALLOWLIST`
   (`host/mcpAnonymousTools.ts`). A feature that registers a name outside it
   fails at boot, and the enumeration and the call both re-check it.
3. **Over which docs.** The tenant comes from the RESOURCE: the public site
   org (`OPENWOP_PUBLIC_SITE_ORG_ID`), resolved through `publicDocsTenant`
   (`host/publicDocsLane.ts`), the ONE public-docs gate the `/docs` doors, the
   nav read, `llms.txt` and the sitemap already share. A doc is returned only
   if it is PUBLISHED, in the `docs` collection, in THAT org. Drafts, non-docs
   pages, docs in another org of the same tenant, and anything in another
   tenant are unreachable. The reads are the tenant surface's own `searchDocs`
   / `getDoc` (`features/docs/surface.ts`), narrowed to the site org
   (`features/docs/publicDocsMcp.ts`), so the two lanes share one definition
   of "a published doc".
4. **Read-only, untrusted input.** Arguments are validated against the tool's
   `inputSchema` before any read (`mcp-server-untrusted-args`), and every
   string argument is bounded to 512 characters on this lane. They reach a
   retrieval index and a slug lookup, never a model, and no run is created, so
   there is no run to stamp `trustBoundary: 'untrusted'` and no content to
   fence.
5. **Rate limit.** `enforceMcpAnonIpRateLimit` (`middleware/rateLimit.ts`), the
   per-IP twin of the existing per-principal MCP budget: same sliding window,
   same canonical 429 with `Retry-After`, reason `mcp_anon_ip_rate`. It counts
   every anonymous request, list and call alike, and runs before any storage
   read. `OPENWOP_MCP_ANON_IP_REQS_PER_MIN`, default 20, floored at 1 (an
   unbounded anonymous lane is not a setting). Per-IP, not per-principal,
   because the cookie posture mints a fresh session for every credential-less
   request, so a per-principal bucket would never fill.
6. **Off by default.** `OPENWOP_MCP_ANON_DOCS_ENABLED=true` is the operator
   switch, default unset (off), so a fresh install's mount refuses anonymous
   callers exactly as before. With it on, the lane is still CLOSED (the same
   401) unless the mount is enabled, a public site org is configured, and the
   `docs` toggle is on for that org's tenant.
7. **Legacy profile only (RFC 0153 §E).** An anonymous principal on the
   current `2026-07-28` profile must be refused unless the host advertises
   `anonymousActor`. This lane does not advertise it, so a current-profile
   anonymous request keeps its 401 and the conformance leg
   `mcp-current-auth-boundary` stays true with the lane on. Serving the lane on
   the current profile would need the RFC 0132 advertisement and is out of
   scope here.
8. **No audit-chain row per anonymous request** (the ADR 1045 / H53 reasoning
   on the unauthenticated branch: a durable chain append per anonymous request
   would hand an anonymous caller unbounded writes). Each request is logged
   (`mcp_anonymous_docs_request`, `mcp_tool_call` with `lane: 'anonymous'`,
   `mcp_tool_denied` with reason `anonymous_not_allowlisted`).

### Residuals, stated

- **Bearer-enforced deployments** (`OPENWOP_AUTH_ENFORCE_BEARER=true`) refuse a
  credential-less request in the auth middleware, before the mount, so the
  lane is reachable only in the cookie posture (the demo's). The mount path
  was deliberately NOT added to `PUBLIC_PATH_PREFIXES`: that would make the
  whole mount credential-optional and CSRF-exempt.
- **Search cost.** An anonymous `docs_search` runs the site tenant's KB
  retrieval. The per-IP budget and the 512-character bound are the cap; the
  budget is per instance (the fleet half applies when shared limits are on).
  **Embedding cost (CORRECTED 2026-12-19, release-manager review of #7030):**
  the lane reaches no chat model, but `docs_search` may embed the query for
  retrieval, so an anonymous caller can spend embedding-provider cost. That
  cost is capped only by the same per-IP budget and the 512-character bound.
- **Not advertised.** No discovery field claims anonymous MCP access; the
  "Connect your agent" affordance on `/docs` stays deferred.

### Implementation record

| Phase | What | Where | Verified by |
|---|---|---|---|
| Revision build | anonymous lane: allowlist seam, legacy-codec dispatcher, route gate, per-IP budget, public read scope | `host/mcpAnonymousTools.ts`, `host/mcpServerRouter.ts` (`dispatchAnonymous`), `routes/mcp.ts` (`serveAnonymousDocsLane`), `middleware/rateLimit.ts` (`enforceMcpAnonIpRateLimit`), `features/docs/publicDocsMcp.ts`, `features/docs/surface.ts` (`searchDocs` / `getDoc` / `docsReadScope`) | `test/adr0557-anonymous-docs-mcp.test.ts`; sabotage witnesses posted on the PR (public predicate, allowlist, rate limit) |

### Operator note

To turn the lane on in a deployment: `OPENWOP_MCP_SERVER_ENABLED=true`,
`OPENWOP_PUBLIC_SITE_ORG_ID=<org>`, the `docs` toggle on for that org's
tenant, and `OPENWOP_MCP_ANON_DOCS_ENABLED=true`. Optionally tune
`OPENWOP_MCP_ANON_IP_REQS_PER_MIN` (default 20).
