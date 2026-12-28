# ADR 0270 — CDP-H: Developer platform — self-service scoped API keys & connector certification

**Status:** implemented (scoped API-key store + verify + auth-middleware wiring + connector-cert lint)
**Date:** 2026-07-05
**Depends on:** ADR 0262 (CDP program + rulings), ADR 0022 (marketplace), ADR 0024 (Connections / `oauthClientStore`), ADR 0035 (pack sandbox), ADR 0002/0006 (auth / RBAC), `middleware/auth.ts`, RFC 0095 (connection packs)
**Part of:** CDP program (ADR 0262). CDP-H, Phase 4 (optional — highest-numbered, lowest-coupling).

## Why this exists

A CDP is also a **developer platform**. openwop-app is already strong here — a full `/v1/*` REST+SSE
API with `/.well-known/openwop` capability discovery (headless-proven, ADR 0168), signed durable
outbound webhooks, an external `@openwop/cli`, an outbound MCP client, and an installable/signed RFC
0095 connector framework. Two gaps remain:

1. **No self-service scoped API keys** — auth is an `OPENWOP_API_KEYS` env CSV (`middleware/auth.ts`);
   there is no per-developer issuance, scoping, or rotation.
2. **No connector certification workflow** — `marketplace` projects on-disk packs with signing/SRI
   trust markers, but there is no in-app lint → sandbox-smoke → review gate before publish.

## Decision

Extend auth + marketplace — no new auth scheme, no second registry (ADR 0262 ruling #1/#5 spirit:
extend the existing owner).

### 1. Self-service scoped API keys / PATs (Phase 4)

A developer-credentials surface issuing **scoped, rotatable** host bearer tokens, composing
`connections/oauthClientStore.ts` + the BYOK `secretResolver` (tokens hashed at rest). Validation
**extends `middleware/auth.ts`** beyond the env CSV, in the existing bearer/cookie modes. Scopes reuse
the RFC 0049 protocol scopes + `host:` management scopes (`accessControlService`). Host-ext — a
host-issued bearer that validates in existing modes is **not** a new wire auth scheme (advertising a
*new* scheme would need an RFC; this doesn't).

### 2. Connector certification workflow (Phase 4)

Extend `marketplace` (ADR 0022) with a certification pipeline: automated pack lint + an **RFC 0035
sandbox smoke** (load/invoke in the vm pack-sandbox) + a review gate, feeding the existing Ed25519
signing + SRI trust markers and the external static-registry publish flow
(`packs/registryInstaller.ts`). Reuses the sandbox + signing seams; adds only the workflow.

### 3. Optional: ephemeral developer test-tenant

An ephemeral throwaway tenant (tenant-isolation already enforced everywhere) with seeded data +
scoped credentials for extension development. Host-ext.

## Scope / non-goals

- **Multi-language generated SDKs** and **API version-negotiation** are noted CDP-program items;
  generated SDKs are host-ext (from the discovery/OpenAPI surface), but explicit version negotiation
  is a wire contract → RFC. Neither is built here beyond the scoped-key foundation.
- Inbound MCP server graduation (default-off today) is an adjacent enhancement, out of scope.

## Phased plan

1. Scoped API-key store + `middleware/auth.ts` validation extension + issuance/rotation UI.
2. Marketplace certification pipeline (lint + sandbox smoke + review → sign/publish).
3. (Optional) ephemeral dev test-tenant.
4. Verify: scoped-key authz boundary test (a key can't exceed its scopes); cert-pipeline reject test.

## Open questions

- [ ] Key scope granularity — reuse RFC 0049 scopes verbatim (recommended) vs a CDP-specific scope set. Default: reuse.
- [ ] Certification: fully automated vs human-review-required for public listing. Default: human review for public, auto for private.

## Consequences

The platform becomes safely programmable by third parties (scoped keys) and its connector ecosystem
gains a trust gate (certification) — both as extensions of the existing auth + marketplace owners, no
parallel systems. Deliberately last in the program (Phase 4): lowest coupling, depends on nothing
earlier, and least CDP-specific.

## Amendment (2026-12-26, issue 7227, asked for by CasaVoga) — a key limited to organizations

A key was limited by workspace and by scope, not by organization. In a workspace with several
organizations, a key handed to an outside service for one of them worked in all of them.

- **The limit.** `orgIds?: string[]` on the key, set when it is created. The issuer must hold
  `host:members:manage` in each. Absent means no limit; an empty list is refused. It is never
  edited: rotation keeps it, and a different limit is a new key.
- **Where it works.** Only on app routes that name one of its organizations in the path
  (`/host/openwop-app/…/orgs/<orgId>…`). Everything else answers 403 `key_org_bound`: other
  organizations, routes that name none, the run protocol and MCP.
- **Why the path.** MEASURED on `d3d2974f15`: 86 of 2,074 route literals (a text scan) name their
  organization in the path. Many of the rest read it from a stored row, a query or a body, and some never
  ask. A gate that trusted each of them to check would fail open wherever one forgot. The path
  is the one form a gate can judge by itself. An adopter that wants a door for such a key gives
  it an `/orgs/:orgId/` path.
- **The second check.** The authority resolvers give such a key nothing in another organization
  and nothing workspace-wide. That covers an organization named in a request body. It is never
  a host superadmin either, whatever scopes it declares.
- **What that reaches today.** Fewer routes than the count above. Many organization routes ask
  for a signed-in person and answer 401 to EVERY API key (media, CMS, the knowledge base,
  prompts and documents, among others). That is older than this limit and unchanged by it. A
  route meant for such a key needs a guard that accepts keys as well as the path.
- **Scopes.** It needs `workspace:read` or `workspace:write`; one that declares only run scopes
  could do nothing and is refused at creation.
- **Deleting an organization** leaves its id on the key. Ids are never reused, so the key simply
  stops working there.
- **Wire:** none. Not done: a limit on keys the CLI sign-in or device pairing creates.

Witness: `adr0795-key-authority.test.ts` ("a key limited to organizations") and
`adr0815-orgs-residual.test.ts` ("creating an API key limited to organizations").
