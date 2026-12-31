> **Published white-label install bundle.** Auto-synced from `openwop/openwop-app` (source `06dca0abcf`). Clone or download the release zip, then follow **[WHITE-LABEL.md](./frontend/react/WHITE-LABEL.md)** to deploy your own. Generated — PRs here are not merged; development happens upstream.

# openwop-app — OpenWOP Application

> **The live reference deployment of an OpenWOP host** — and a white-label starting point you can fork and rebrand. Consumes the protocol via the published [`@openwop/openwop`](https://www.npmjs.com/package/@openwop/openwop) SDK; the protocol spec itself lives in [`openwop/openwop`](https://github.com/openwop/openwop). Carved from that monorepo (`apps/workflow-engine`) with full history.
>
> **Status:** Runs in production at [app.openwop.dev](https://app.openwop.dev/). Adopt it as a white-label template (see [`frontend/react/WHITE-LABEL.md`](./frontend/react/WHITE-LABEL.md)); harden against your own security review before your own production use. Productionization state is tracked upstream in the steward assessments (upstream only: `docs/steward/CODEBASE-ASSESSMENT.md`, `docs/steward/UX-ASSESSMENT.md`, `docs/steward/DATA-ASSESSMENT.md`).
> **SDK:** consumes `@openwop/openwop` `2.0.0` (major 2) only — discovery is read at major 2 through `client/capabilitiesV2Adapter.ts` and the debug bundle through its host-extension twin (ADR 0730) — and `@openwop/openwop-conformance` for the black-box suite.
> **License:** [Apache-2.0](./LICENSE).
>
> **Live:** [app.openwop.dev](https://app.openwop.dev/). Sign up free (email, Google or GitHub) to keep your work and use the built-in AI; without signing in you get a private, cookie-scoped sandbox. [Smoke test](./DEPLOY-SMOKE.md) · [Privacy](https://app.openwop.dev/privacy)

A deployable reference application demonstrating the full vertical slice of an OpenWOP host: a Cloud Run-shape TypeScript backend that implements the OpenWOP v2 wire contract, paired with a React frontend that consumes it via the published SDK.

## What this app demonstrates

### Backend (`backend/typescript/`)

- **All four canonical run-lifecycle endpoints** — `POST /runs`, `GET /runs/{id}`, `POST /runs/{id}/cancel`, `POST /runs/{id}:fork`
- **All four interrupt `kind`s** — `approval`, `clarification`, `refinement`, `cancellation` — wired through `POST /runs/{id}/interrupts/{nodeId}` and the signed-token callback `POST /interrupts/{token}`
- **SSE event stream** with the four canonical stream modes (`values` / `updates` / `messages` / `debug`) and `Last-Event-ID` resume
- **Two-layer idempotency** — HTTP `Idempotency-Key` + engine `invocationId`
- **BYOK end-to-end** — node manifest declares `requires.secrets[]`, run options carry `credentialRef`, secret resolves at execute time, secret material is stripped from persisted run-doc / events / errors
- **Pack consumption** — fetch + verify + extract pack tarballs from `packs.openwop.dev` at boot (SHA-256 SRI + Ed25519 sig over `pack.json` bytes per `registry/scripts/verify-signatures.mjs`). Installed packs survive across restarts under `~/.openwop-packs/` and are re-verified against their trust marker on every load to catch post-install tampering.
- **MCP server mount** (RFC 0020) — opt-in JSON-RPC endpoint at `POST /host/openwop-app/mcp` that lets external MCP clients (Claude Desktop, Cursor, conformance harness) discover and invoke workflows as MCP tools/resources/prompts, with bidirectional `sampling/createMessage` + `elicitation/create` bridged into `ctx.callAI` / `ctx.suspend`. Env-gated on `OPENWOP_MCP_SERVER_ENABLED=true`. OFF in a fresh install (production `app.openwop.dev` runs it ON, see `DEPLOY.md`); the boot log emits a `NEVER enable in production without auth review` warning when ON. All 6 `mcp-server-*.test.ts` conformance scenarios pass behaviorally against this mount.
- **Operator-configured outbound MCP server** (H21 / ADR 0553) — point the host's MCP *client* at a server you run: `OPENWOP_MCP_SERVER_URL=https://mcp.internal.example` (optionally `OPENWOP_MCP_SERVER_ID` — default `operator-mcp` — `OPENWOP_MCP_SERVER_LABEL`, and `OPENWOP_MCP_SERVER_TOKEN_REF` naming a BYOK credential for the bearer, never a plaintext token). The URL is registered as a curated `reach:'mcp'` Connections provider at boot, so calls travel the ordinary outbound pipeline — governance allow-list, RFC 0093 egress guard, `run.metadata.connectionUse[]` provenance, and the `<UNTRUSTED>` trust boundary on every tool result. Unset ⇒ no server, and a call with no `serverId` fails typed rather than silently doing nothing. A declared-but-unresolvable token ref is refused rather than downgraded to an unauthenticated call; the ref resolves host-global, so it needs `OPENWOP_BYOK_EPHEMERAL=false`. Non-`https` targets require `OPENWOP_WEBHOOK_ALLOW_PRIVATE=true` (test/conformance posture only).
- **Full `core.openwop.*` + reference `vendor.myndhyve.*` palette out of the box** — every core pack in the repo (`a2a, agents, ai, crypto, data, db, examples, files, flow, hitl, http, integration, mcp, messaging, obs, rag, storage, triggers`) **plus the reference vendor packs** (`chat, canvas, kanban, knowledge-tools, launch-studio, web-research`) surfaces in the visual builder — the app now wires their `host.{chat,canvas,kanban,knowledge,launchStudio,webResearch}` surfaces (+ `host.a2a`, `host.triggers`, `host.db.nosql`) so those nodes run, not just render. Unsigned packs from the repo are mounted as dev-mode symlinks alongside signed registry installs; the catalog response marks any node whose host surface isn't advertised so the UI can dim it and the inspector can explain. See `ARCHITECTURE.md §"Pack coverage"`.
- **Pluggable host surfaces** — `ctx.storage.{kv,table,cache,blob,queue}`, `ctx.db.{sql,vector}`, `ctx.fs`, `ctx.queueBus`, `ctx.observability` run on process-local adapters by default (state is wiped on restart) and on durable backends when configured: `OPENWOP_SURFACE_BACKEND=durable` with Postgres, pgvector and S3/GCS, each boot-checked before the process listens. Production runs the durable set (`DEPLOY.md` § surfaces). See `ARCHITECTURE.md §"Path to real backends"`.
- **`aiProviders` host surface end-to-end** — packs that declare `peerDependencies: { aiProviders: "supported" }` (e.g., `core.openwop.ai`) execute via `ctx.callAI(...)` per `spec/v2/core/host-services.md` § `aiProviders`. All four policy modes (`disabled` / `optional` / `required` / `restricted`) are gated; credentials resolved by convention (`secrets[provider]` then `<provider>-*` / `<provider>:*` prefixes); cleartext API keys never cross the result boundary or land in events; provider-specific error bodies are NEVER forwarded (they get mapped to the canonical error codes in `spec/v2/errors.json` so upstream credential-shaped error payloads can't leak through). `OPENWOP_AI_POLICY_<PROVIDER>` env-vars drive the resolver.
- **Prompt-library composition seam (RFC 0027 Phase A)** — advertises `capabilities.prompts.{supported: true, endpointsSupported: true, mutableLibrary: true, observability: "full"}`. The composition pipeline (`src/host/promptCompose.ts`) implements RFC 0027 §E's secret redaction (`[REDACTED:<credentialRef>]` markers) + untrusted-content wrapping (`<UNTRUSTED>...</UNTRUSTED>`) + sha256 deterministic hashing for `prompt.composed` events. Exercised end-to-end via `POST /host/openwop-app/prompt/compose` (host-extension test seam) by the conformance scenarios `prompt-composed-secret-redaction.test.ts` + `prompt-composed-trust-marker.test.ts`. The RFC 0028 `/prompts*` REST surface (`GET /prompts`, `GET /prompts/{templateId}`, `POST /prompts:render`) is served (`routes/prompts.ts`), so `endpointsSupported` is advertised `true`.
- **OTel under `openwop.*`** with W3C `traceparent` propagation
- **Cloud Run shape** — single container, `$PORT`, `/health` + `/readiness`, multi-stage Dockerfile with esbuild bundle
- **Conformance harness** — `npm run test:conformance` runs `@openwop/openwop-conformance` against the local service
- **Multi-member B2B workspace tenancy + RBAC (ADR 0015)** — the tenant *is* the workspace. A signed-in user gets a personal workspace, can create **shared workspaces**, **invite members** with RFC 0049 roles (`owner` / `admin` / `editor` / `viewer`), and **switch** the active workspace — membership-gated and fail-closed, so one session only ever holds one active workspace (RFC 0048 §D cross-workspace isolation). A **≥1-owner invariant** is enforced atomically on member demote/remove (`updateMember` / `deleteMember`, post-write re-check) with an **ownership-transfer** escape hatch (`POST /host/openwop-app/orgs/:orgId/members/:memberId/transfer-ownership`); **account deletion cascades** the user out of their shared workspaces and *refuses* — rather than orphaning — any workspace they solely own. Intra-workspace role-scoping on the *protocol* surface is gated on `OPENWOP_AUTHORIZATION_ENFORCEMENT` (advertised via `capabilities.authorization` only when honored). See [`docs/adr/0015-workspace-as-tenant-b2b.md`](docs/adr/0015-workspace-as-tenant-b2b.md).
- **Real enterprise auth — OIDC, password, MFA (TOTP), SAML 2.0 SSO + SCIM 2.0 provisioning (ADR 0002 / RFC 0050)** — sign in with a federated OIDC issuer, an email/password local account (with optional TOTP MFA), or **enterprise SSO** against a real IdP (Okta / Azure AD / Ping) via a production SAML Service Provider (real XML-DSig); **SCIM 2.0** endpoints sync joiner/mover/leaver lifecycle out-of-band (fail-closed deactivation). Both are env-gated OFF until configured and advertised honestly (`openwop-auth-saml` / `openwop-auth-scim` appear in `/.well-known/openwop` only when the host can back them). Every method resolves to one durable `User` with a stable `user:<id>` subject (ADR 0003). See [**Enterprise SSO (SAML 2.0)**](#enterprise-sso-saml-20--okta--azure-ad--ping) below to configure it.
- **DAG executor with concurrent paths** — workflows are no longer limited to a single linear chain. The scheduler (`src/executor/scheduler.ts`) drains a topological ready-queue with bounded concurrency (`OPENWOP_MAX_CONCURRENT_NODES`, default 8) and honors the five canonical `WorkflowEdge.triggerRule` values from `schemas/v2/workflow-definition.schema.json` (`all_success` / `any_success` / `all_complete` / `none_failed` / `any_failed`). Edge `condition` predicates filter per-edge input contributions. Per-node outputs land in a port-keyed map (`{ output: ... }`); downstream nodes read by `targetInput` from any incoming edge. Suspended branches keep the run alive while other branches drain; on resume, the resolved node flips to `completed` and the scheduler re-enters. Cycles reject at run-start with `cycle_detected`. Linear workflows are a degenerate case of the same scheduler — back-compat preserved bit-for-bit.
- **Enterprise Work-Twin agent suite (ADR 0031/0032/0033)** — a seeded portfolio of **ten role-based work twins** (Chief of Staff, Executive Operations, Sales Execution, Customer Success, Finance Close, IT Service Desk, Internal Communications, Recruiting Coordinator, People Operations, Contract & Procurement) built entirely on the existing roster / workflow / scheduler / connections seams — not a parallel system. Each twin carries a rich **`agentProfile`** (`GET/PUT /host/openwop-app/agents/:id/profile`: config params, permissions, HITL, escalation, channels, metrics, `requiredConnections`, autonomy + `capabilities`), binds a portfolio from a pinned **44-template workflow pack** (`tmpl.*`, approval-gated), and runs at draft/recommend autonomy with **`requiredConnections` activation gating** (fail-closed / `supported:false` until a Connection is configured). The **assistant operating-rhythm capability is core + profile-activated** — decoupled from `roleKey` so any agent (Iris, Exec-Ops) activates it over the shared tenant work-graph (ADR 0023 §Correction). See [`FEATURES.md`](FEATURES.md) § "Enterprise Work-Twin agent suite".

### Frontend (`frontend/react/`)

- **`@openwop/openwop` SDK consumption from the browser** — same package as the BE for wire types
- **Run lifecycle UI** — create, status, cancel, fork from any event
- **SSE event stream rendering** with `Last-Event-ID` resume across reconnect
- **Interrupt rendering for all four `kind`s** — reference cards demonstrating the host-extension renderer pattern
- **Capability discovery panel** — live render of `GET /.well-known/openwop`
- **BYOK key entry + policy explainer** — visualizes the resolution order
- **Branching + merging in the builder** — drag a second outgoing edge from any node for fan-out; multiple edges into a single target node form a fan-in. The right-hand inspector exposes the edge's `triggerRule` (`all_success` / `any_success` / `all_complete` / `none_failed` / `any_failed`) and optional `condition` predicate (`path`+`op`+`value` over the source's output). Cycles still reject at save time.

## What this app is NOT

- **Not an independent host.** It is a steward-run host (tier 1, self-certified). Latest major-2 measurement: **568 pass / 7 fail / 11 skipped** against `@openwop/openwop-conformance` 2.49.1 (2026-11-15), profiles `openwop-discovery-core` and `openwop-core-standard`. The 7 failures are the production-profile family (idempotency across five retries; expired run must answer 404/410) and budget accounting; the 11 skips are the declared sandbox opt-out. Source of truth: `../openwop/INTEROP-MATRIX.md`.
- **Not normative.** Reference implementation of an OpenWOP v2 host; not part of the spec corpus.
- **Not coupled to one cloud.** The single container image runs on any platform, and [`deploy/`](./deploy/README.md) ships ready-made packs for **Docker Compose** (the cloud-free default), **Fly.io**, **Render/Railway**, **AWS**, **Azure**, and **Google Cloud**. Storage, BYOK key-wrapping (KMS), identity (OIDC), and object storage are env-selected behind interfaces; the cloud SDKs are *optional* dependencies loaded only when chosen. Real KMS backends exist for **AWS KMS**, **Azure Key Vault**, and **Google Cloud KMS** (`OPENWOP_BYOK_KMS_KEY=aws-kms:… / azure-keyvault:… / projects/…`), plus a portable local-AES fallback.
- **Not a fork of the production-grade postgres host.** It deliberately omits the audit-log integrity profile, multi-region partition handling, and other production concerns outside this app's scope. (The webhook delivery queue IS durable: `webhook_deliveries` rows with lease-based claims, exponential backoff, `dead` rows, operator retry and retention purge live in the shared `Storage` — sqlite or Postgres — and survive restarts; see `host/webhookDeliveryWorker.ts`.)
- **Tenancy invariants over the in-memory tier.** The workspace ≥1-owner guard (and other read-then-write invariants) are enforced over the in-memory / portable `DurableCollection` with a **post-write re-check + compensating restore** — correct (it never leaves a workspace ownerless, even across instances under read-committed reads), but a concurrent collision returns a *retryable* `409` rather than serializing, and a reader can transiently observe the mid-operation state. A production multi-region host should back these with a real DB transaction or a `CHECK`/uniqueness constraint. The public demo also runs with `OPENWOP_AUTHORIZATION_ENFORCEMENT=off` — role-scoping is *previewed*, not enforced, on the protocol surface (flip it on for enforced B2B; see the ADR 0015 "Deployment postures" table and [`ARCHITECTURE.md §"Path to real backends"`](ARCHITECTURE.md)).

### `aiProviders` known limits

- **Embeddings, image generation, video generation** — advertised as `false`; the corresponding `core.ai` pack nodes throw `host_capability_missing`. The app's `providers/dispatch.ts` only wires the three chat-completion endpoints.
- **Tool-calling covers four providers** — advertised via `aiProviders.toolCalling.providers: ['anthropic', 'openai', 'google', 'minimax']` (`aiProviders/aiProvidersHost.ts`; OpenAI and Gemini rounds in `providers/dispatchProviderTools.ts`). Packs requesting tool-calling on any other provider fail with `host_capability_missing`.
- **Tool-calling is single-round** — `ctx.callAIWithTools(...)` returns `{ content, toolCalls[], finishReason, usage, model }` from one provider round trip. The pack (or downstream workflow nodes) is responsible for executing the tools and re-invoking the LLM with results appended to `messages`. The app's chat tab uses a separate multi-round helper (`dispatchAnthropicWithTools`) for its in-bubble tool-use loop; that is not exposed on `ctx`.
- **Per-tenant policy uses env-var defaults** — `OPENWOP_AI_POLICY_<PROVIDER>` env vars apply to every `(tenantId, scopeId)` tuple. Real hosts persist per-tenant policy in their tenants table; the policy resolver's signature accepts `{tenantId, scopeId}` so swapping the impl is a one-file change.
- **Sub-run-via-tool tenant inheritance** — when the chat node invokes a workflow as a tool, the sub-run inherits the chat run's `tenantId` / `scopeId` (not hardcoded). See `subruns/subRunDispatcher.ts`.
- **No host-managed credential of last resort** — every AI call requires a BYOK secret. `req.credentialRef` is honored when explicitly passed; otherwise the host falls back to `secrets[provider]` (e.g., `secrets['anthropic']`) and then any secret prefixed with `<provider>-` or `<provider>:`.

## Quickstart

The repo-local CLI can check and launch the full demo:

```bash
node cli/openwop.mjs doctor
node cli/openwop.mjs demo start
```

Manual startup still works:

```bash
# Terminal 1 — backend
cd backend/typescript
npm install
npm run dev          # listens on http://localhost:8080

# Terminal 2 — frontend
cd frontend/react
npm install
npm run dev          # opens http://localhost:5173
```

The frontend connects to `http://localhost:8080` by default. Override with `VITE_OPENWOP_BASE_URL` in a `.env.local`.

### Deploy

The app runs on any host — pick a deploy pack under [`deploy/`](./deploy/README.md):

| Pack | Best for |
|---|---|
| [`deploy/compose`](./deploy/compose/) | laptop / VPS / on-prem — cloud-free default (`docker compose up`) |
| [`deploy/fly`](./deploy/fly/) | fastest self-serve cloud deploy |
| [`deploy/render`](./deploy/render/) | low-config PaaS (Render / Railway) |
| [`deploy/aws`](./deploy/aws/) | enterprise — Fargate + RDS + Secrets Manager + KMS |
| [`deploy/azure`](./deploy/azure/) | enterprise — Container Apps + PostgreSQL + Key Vault |
| [`deploy/gcp`](./deploy/gcp/) | the steward's reference deploy (`app.openwop.dev`) |

[`deploy/README.md`](./deploy/README.md) is the choose-your-host index and documents the **host contract** (the capability set every pack satisfies) and the deploy postures. The capability-keyed env surface is in [`backend/typescript/.env.example`](./backend/typescript/.env.example).

### Smoke test (BE only)

```bash
curl http://localhost:8080/.well-known/openwop | jq
curl -X POST http://localhost:8080/runs \
  -H 'Authorization: Bearer sample-token' \
  -H 'Content-Type: application/json' \
  -d '{"workflowId":"openwop-app.uppercase","tenantId":"demo","inputs":{"text":"hello"}}'
```

### Conformance

```bash
cd backend/typescript
npm run test:conformance
```

The harness boots the sample backend in-process on port **18080 by default**. That
port is a scan START, not a fixture: if it is busy — two worktrees running
`npm run ci` on one machine is the common case — the harness moves up to the next
free port and says so in its `[conformance] host port …` boot line. Pin it with
`OPENWOP_CONFORMANCE_PORT=<n>` when something else must know the number in
advance; a **pinned** port that is busy is a hard error, never silently moved.

Current pass matrix: this host is measured at **major 2 only** (v1 is retired). The
latest certified result is **568 pass / 7 fail / 11 skipped** against
`@openwop/openwop-conformance` **2.49.1** (2026-11-15). Open gaps:

| Family | Result | Why |
|---|---|---|
| `v2-production-profile` | ❌ fails | Idempotency across five retries; an expired run must answer `404`/`410` |
| `v2-budget-accounting` (RFC 0084) | ❌ fails | Consumed / reserved / threshold-once accounting |
| Sandbox isolation (RFC 0173 pack isolation) | ⏭ skipped (11) | Declared opt-out: no pack sandbox |
| Durable single-instance rung (0158 kill test) | ◐ side revision only | Passes only on a 0%-traffic side revision, not the production bundle |

The per-scenario record and signed bundle are in `../openwop/INTEROP-MATRIX.md`.
Every deploy also runs the major-2 ratchet (`scripts/check-conformance-major2.sh`):
no unlisted v2 red may ship.

## Protocol versions: v2 only (v1 is retired and removed)

This host speaks **OpenWOP v2**. v1 is **retired** (ADR 0812):
- `/v1/*` answers `410`. Every route in this README is the unversioned one
  (`POST /runs`, `POST /host/openwop-app/byok/secrets`, …); a recipe that still
  says `/v1/…` is out of date. The one deliberate exception is the OAuth
  callback below, which the host keeps sending until you opt out.
- Public unauthenticated v1 reads get a bodiless `308` to the unversioned path
  (ADR 0806), so links others hold keep working.
- Discovery advertises only `"2.0"`.

app.openwop.dev retired v1 on 2026-10-04, and RFC 0234 lets a host drop 1.x
from that date.

- **Clients:** call the unversioned root with `OpenWOP-Version: 2`.
  `@openwop/cli` ≥ 1.4.1 does.
- **v1 cannot be re-enabled.** It was removed from this codebase (ADR 0812
  P3c), and the former opt-in `OPENWOP_V1_RETIRED=false` no longer does
  anything. Pin an older release if you still need a 1.x host.
- A host that still has v1 webhook subscriptions (registered under major 1)
  stops delivering to them once v1 is retired, and logs
  `webhook_v1_subscription_not_delivered`. Re-register them under major 2.
- The procedure is in `docs/runbooks/V1-RETIREMENT-CUT.md`.

## Deploy to Cloud Run

```bash
cd backend/typescript
gcloud run deploy workflow-engine --source . --region us-central1
```

The Dockerfile is pre-wired for `--source` deploys. For real production:

- Replace the in-memory secret resolver (`src/byok/secretResolver.ts`) with a KMS-backed implementation.
- Replace the sqlite storage adapter (`src/storage/sqlite/`) with Postgres / Firestore / DynamoDB.
- Replace the stub identity resolver (`src/host/identityResolver.ts`) with Firebase Auth / OIDC / your IdP.
- Wire the OTel SDK to your collector (replace the console exporter in `src/observability/tracer.ts`).
- Add the Cloud Tasks dispatch surface (mirror `services/workflow-runtime/src/runDispatch/` from the MyndHyve reference).

### Tenant isolation shadow (optional, off by default)

Two log-only switches count rows of another tenant reaching a tenant's request
(ADR 1185 ISO-6). Neither changes a result or blocks anything; both report on
**Settings → Data health** (`Tenant isolation shadow`) and log
`rls_shadow_violation`.

- `OPENWOP_TENANT_SHADOW=log` checks the rows each query returns, in the app.
  Works on Postgres and SQLite.
- `OPENWOP_PG_RLS=shadow` (Postgres only) puts a permissive shadow policy on
  `runs`, `dispatch_outbox`, `idempotent_response`, `workspace_files` and
  `chat_sessions`, with `ENABLE` and **`FORCE ROW LEVEL SECURITY`**.
  `OPENWOP_PG_RLS_TABLES=a,b` narrows the list; `OPENWOP_PG_RLS_TABLES=` (set
  and empty) or `OPENWOP_PG_RLS=off` removes everything again at the next boot,
  with no deploy.
  `OPENWOP_PG_RLS_GROUPS=1,2` adds rollout group 2 (`events`, `interrupts`,
  `invocation_log`, `invocation_claim`, `webhooks`, `webhook_deliveries`,
  `audit_log`); unset means group 1 only, and setting it back to `1` removes
  group 2's policies at the next boot. Group 2 is shadow and rehearsal only:
  `enforce` refuses its tables (Data Health shows them as not eligible).
- `OPENWOP_PG_RLS=rehearse`, then `enforce` (Postgres only, opt-in per install):
  rehearsal sends every statement on those tables with its tenant and counts
  each call enforcement would refuse; **Settings → Data health** → *Tenant
  isolation enforcement* says when each table is ready (hours, not weeks).
  `enforce` then moves a table only past that gate. `OPENWOP_PG_RLS_ESCAPE=1`
  turns enforcement back into rehearsal. See DEPLOY.md § "Tenant isolation
  enforcement".

> **Backups under `OPENWOP_PG_RLS=shadow`:** `FORCE` makes the policies apply to
> the table owner, and a plain `pg_dump` then **fails** on those tables ("query
> would be affected by row-level security policy"). Add
> `--enable-row-security` to every `pg_dump` you run (as `scripts/restore-drill.sh`
> now does). Under shadow it dumps every row. Whether Cloud SQL's managed
> export is affected is not verified yet (ADR 1185 Q6): run a restore drill
> after turning shadow on. See DEPLOY.md § "Tenant isolation shadow".
>
> **Backups under `OPENWOP_PG_RLS=enforce`:** `pg_dump --enable-row-security`
> then **succeeds and dumps no rows** of an enforced table, because the dump
> session carries no tenant. Run every dump with
> `PGOPTIONS='-c app.tenant_bypass=on'` as well (`scripts/restore-drill.sh`
> does), and check row counts.

## Enterprise SSO (SAML 2.0 — Okta / Azure AD / Ping)

The backend ships a **production SAML 2.0 Service Provider** (`src/host/auth/samlSso.ts`,
real XML-DSig via `@node-saml/node-saml`) so a company can turn on real enterprise
SSO alongside OIDC + password (ADR 0002, riding the accepted RFC 0050
`openwop-auth-saml`). It is **OFF until configured** — honest gating: when the four
required `OPENWOP_SAML_*` vars are unset, the host does **not** advertise
`openwop-auth-saml` in `/.well-known/openwop`, the "Sign in with SSO" button is
hidden, and every SP route `404`s. Setting them flips all three on at once.

On a validated assertion the ACS provisions a durable `User` keyed `saml:<NameID>`
(the stable, opaque RBAC subject — ADR 0003) and issues a session cookie; IdP
groups are captured verbatim for host-side group→role mapping (ADR 0006).

**SP routes** (pre-auth — the assertion signature is the credential):

| Route | Purpose |
|---|---|
| `GET  /host/openwop-app/auth/saml/sso/login[?returnTo=/]` | SP-initiated redirect to the IdP |
| `POST /host/openwop-app/auth/saml/sso/acs` | IdP POSTs the `SAMLResponse` → validate → session |
| `GET  /host/openwop-app/auth/saml/sso/metadata` | SP metadata XML (upload to the IdP) |

### Configure (two sides — IdP + this host)

**1. In your IdP (Okta example) — create a "SAML 2.0" app:**

- **Single sign-on URL (ACS):** `https://<your-host>/api/host/openwop-app/auth/saml/sso/acs`
- **Audience URI (SP Entity ID):** a stable value, e.g. `https://<your-host>/saml`
  (use the **same** value as `OPENWOP_SAML_SP_ENTITY_ID` below)
- **Name ID format:** `EmailAddress` (recommended); add a `groups` attribute if you
  want IdP groups captured.
- *(Optional)* instead of typing the above, import this SP's metadata URL:
  `https://<your-host>/api/host/openwop-app/auth/saml/sso/metadata`

Then, from the app's **Sign On** tab, copy the **Identity Provider Single Sign-On
URL** and the **X.509 Signing Certificate**.

**2. On this host — set five env vars** (the first four are required; the fifth
defaults to `default`). Locally, drop them in `backend/typescript/.env`:

```bash
OPENWOP_SAML_IDP_SSO_URL=https://<your-org>.okta.com/app/<app-id>/sso/saml
OPENWOP_SAML_IDP_CERT=<X.509 signing cert — full PEM, or one-line base64 body>
OPENWOP_SAML_SP_ENTITY_ID=https://<your-host>/saml
OPENWOP_SAML_ACS_URL=https://<your-host>/api/host/openwop-app/auth/saml/sso/acs
OPENWOP_SAML_TENANT=<workspace SAML users land in; default `default`>
```

**On Cloud Run**, add them **incrementally** so the rest of the live config (the
7-secret + env binding) is preserved — use `--update-*`, never `--set-*`, and keep
the certificate in Secret Manager rather than a plaintext env var:

> **A bare `gcloud run services update` does not take effect anywhere in this README (CE-16, 2026-10-05).**
> `scripts/deploy.sh` routes traffic BY NAME, so the service's traffic spec pins one
> revision and any `services update` mints a new revision that receives **0%
> traffic** — the change never reaches a request, and gcloud's success line does not
> say so. Run it through **`scripts/update-env.sh KEY=VALUE …`** (other flags after
> `--`, e.g. `-- --update-secrets=NAME=secret:latest`), which verifies the new
> revision (Ready, same commit, every value) and shifts 100% to it by name. If you
> run gcloud directly, follow it with
> `gcloud run services update-traffic <service> --to-revisions <new-revision>=100`.

```bash
gcloud run services update openwop-app-backend \
  --region us-central1 --project openwop-dev \
  --update-env-vars OPENWOP_SAML_IDP_SSO_URL=https://<org>.okta.com/app/<id>/sso/saml,OPENWOP_SAML_SP_ENTITY_ID=https://app.openwop.dev/saml,OPENWOP_SAML_ACS_URL=https://app.openwop.dev/api/host/openwop-app/auth/saml/sso/acs,OPENWOP_SAML_TENANT=<tenant> \
  --update-secrets OPENWOP_SAML_IDP_CERT=<secret-name>:latest
```

**Verify:** `curl https://<your-host>/api/.well-known/openwop` lists
`openwop-auth-saml` under `auth.profiles`, the SSO button appears on the sign-in
card, and a full IdP-initiated login lands you in the `OPENWOP_SAML_TENANT`
workspace. The complete knob inventory + Okta walkthrough also lives in
[`backend/typescript/.env.example`](backend/typescript/.env.example).

### Who administers the SAML tenant (USERS-19 — changed 2026-09)

**Before** `USERS-19` (ADR 0621 / ADR 0617 D2) every SAML user was the
*implicit owner* of `OPENWOP_SAML_TENANT`: the session's `personalTenant` IS
that tenant, and the route-auth layer treated "active tenant === personal
tenant" as "the caller owns it" — so any SAML member could PATCH, disable or
delete any user, and the tenant's `requireMfa` policy was never enforced on
SAML sessions. **Now** the implicit-owner short-circuit fires only for a
personal-*shaped* tenant (`user:` / `anon:`); in `OPENWOP_SAML_TENANT` (or
`default`) authority is **membership-derived**: `assertTenantScope` →
`resolveSubjectScopesUnion` unions the caller's **member** roles with the
roles of the host **groups** (ADR 0006) the member row belongs to. A SAML login
provisions the durable `User` and captures IdP groups verbatim on it, but it
does **not** seat a member row, and captured IdP groups are **not**
auto-mapped to host roles.

**Deployment impact:** a SAML-only deployment with no member rows now answers
`403 forbidden_scope` on every admin route (`/users/users/*`, members, roles,
governance) until the **first owner is seated**. The person signs in through SAML once; then
the operator seats them with the wildcard operator key — `OPENWOP_API_KEYS=<key>:*`
(the `:*` suffix must be written explicitly; a bare key is scoped to `default`) —
or as a superadmin whose own tenant is in `OPENWOP_SUPERADMIN_TENANTS`:

```bash
curl -X POST https://<your-host>/api/host/openwop-app/sso-tenant/owners \
  -H 'Authorization: Bearer <operator key>' -H 'content-type: application/json' \
  -d '{"nameId":"<the NameID your provider sends>"}'
```

This also works when the organization already exists and nobody owns it.

A visitor can never become the first owner: opening the app writes no role, and
creating the first organization in this tenant is refused.

**If `OPENWOP_SAML_TENANT` is not set, or is blank, SAML users share `default`.** Up to version 0.26.1 each of
them had owner rights on workspace-wide features there (entities, environments, and any API key they
made) without holding a role. They now have only the roles they are given. The server logs
`saml_tenant_has_no_owner` at start until an owner is seated. A `user:` or `anon:` value
for `OPENWOP_SAML_TENANT` stops the server from starting, because everyone in it would be its owner.

**Review existing owners after upgrading.** Up to version 0.26.1 the workspace list wrote
an `owner` membership in this tenant for **every SAML user who opened the app**. Those
rows are kept, because a real owner looks the same. List them with
`GET /host/openwop-app/sso-tenant/owners` (read-only; `looksAutomatic: true`
marks a row that matches the automatic shape, which is a hint, not proof), then
remove or change the ones you did not intend in **Access → Members**.

**Remove every row of that person, not only the first.** An owner role in any
organization of this tenant is an owner role in all of it, and someone who was made an
owner could also create an organization, which gave them another row. The list has one
entry per role: `orgId` says which organization it is in (`orgId` equal to `tenantId`
is the tenant itself), and `viaGroupId` means it comes from a group, so take them out of
that group.

**In an organization they created, seat an owner first.** They are its only owner, so
nobody else can manage it and their row cannot be removed (`409 last_owner`). Send the
same `POST` with the organization's `orgId` from the list:

```bash
curl -X POST https://<your-host>/api/host/openwop-app/sso-tenant/owners \
  -H 'Authorization: Bearer <operator key>' -H 'content-type: application/json' \
  -d '{"nameId":"<the NameID of the owner you chose>","orgId":"<orgId>"}'
```

This makes them an owner of the tenant itself too, not only of that organization, so choose
someone who may manage all of it. That person can then remove the row in that organization. The same holds for the tenant
itself: seat an owner there before you remove the last one. They have lost owner rights when the list no longer shows their `subject`.
(If `OPENWOP_SAML_TENANT` is a `ws:` workspace, an owner of one organization owns only
that organization.)

The owner then seats
everyone else from **Access → Members**, or through an ADR 0006 host group.
Webhooks, trigger subscriptions and A2A push addresses in the SAML tenant also need
an admin (ADR 0755, changed 2026-12): with nobody seated they are refused to every
SAML user, and the refusal points here. An operator key keeps working.
`requireMfa` on the SAML tenant is now enforced on SAML sessions too (the
`/users/me/security` enrollment read and the workspace switch stay exempt so
a refused session can still enroll).

### A workspace's own sign-on (ADR-1345)

A shared workspace can add its own SAML provider beside the host-wide one above. It
is off until you turn on the `workspace-sso` switch, it needs
`OPENWOP_PUBLIC_BASE_URL`, and it has no screen yet: an owner sets it up through
`/host/openwop-app/workspace-sso` (see the "Workspace sign-on" row in
[`FEATURES.md`](FEATURES.md)).

**To end it,** an owner or admin who signs in directly:

1. Turns it off with `POST …/workspace-sso/status` and `{"status":"off"}`, or deletes it
   with `DELETE …/workspace-sso`. Everyone who came through it is signed out on their
   next request.
2. Reviews what those people leave behind. They could never create API keys, webhooks,
   triggers or shop agent clients, approve or link outside message senders, add relay
   routing rules, or invite anyone, but some narrower things keep working.
   The answer to step 1 has a `review` list with links:
   - **Members** (`/orgs`): remove people who should no longer be listed, and check roles
     and pending invitations.
   - **Webhooks** (`/operations/webhooks`).
   - **Shared links** (`/sharing`): revoke the ones you do not want to keep.
   - **Message senders** (`/access/channels`, when Channels into chat is on): the people
     approved to write in. Senders approved for a whole relay channel have no screen; list
     and remove them with `GET` and `DELETE /host/openwop-app/messaging/allowlist`.
   - If you use them: outside collaborators (`/collab`), dealer portal links (`/dealers`),
     chat widgets (`/widgets`) and app connections (`/connections`).

### SCIM 2.0 provisioning (joiner / mover / leaver)

SSO authenticates a *login*; **SCIM** provisions and de-provisions the *account*
out-of-band, so when someone joins, changes teams, or leaves in the IdP, the host
reflects it without anyone signing in. The backend exposes bearer-authed SCIM 2.0
endpoints (`src/routes/authScim.ts`) — also **OFF until configured** and advertised
honestly (`openwop-auth-scim` appears only when `OPENWOP_SCIM_BEARER` is set).

| Route (IdP base `https://<host>/api/scim/v2`) | Purpose |
|---|---|
| `POST   /scim/v2/Users` | create/upsert a principal (`scim:<userName>`) |
| `PATCH  /scim/v2/Users/{id}` `{ active }` | reactivate / deactivate |
| `DELETE /scim/v2/Users/{id}` | deactivate (leaver) — **fail-closed**: a disabled user stops resolving |
| `POST   /scim/v2/Groups` | group-membership sync (→ host-side roles, ADR 0006) |

Each request must present the IdP's SCIM bearer (constant-time compared against
`OPENWOP_SCIM_BEARER`); the routes self-authenticate and bypass the session layer,
so they work even under the hardened bearer-required posture
(`OPENWOP_AUTH_ENFORCE_BEARER=true`) a real provisioning client runs.

**Configure (Okta example):** on the SAML app's **Provisioning** tab, enable API
integration with **SCIM Base URL** `https://<your-host>/api/scim/v2` and
**Authentication → HTTP Header → Bearer** = your `OPENWOP_SCIM_BEARER`; enable
Create / Update / Deactivate Users and Push Groups. Then set the host vars (keep
the bearer in Secret Manager):

```bash
gcloud run services update openwop-app-backend \
  --region us-central1 --project openwop-dev \
  --update-secrets OPENWOP_SCIM_BEARER=<secret-name>:latest \
  --update-env-vars OPENWOP_SCIM_TENANT=<tenant>
```

`OPENWOP_SCIM_TENANT` defaults to a dedicated `scim` namespace (so a SCIM bearer
can never address password/OIDC accounts it didn't provision). **When SAML SSO is
also configured, it MUST equal `OPENWOP_SAML_TENANT`** — the RFC 0159 leaver
contract (a SCIM deactivation denies the linked SAML login) keys its deny on ONE
tenant, and with differing values it can never fire: the host logs
`subject_link_realms_misaligned` at boot and withholds
`capabilities.auth.subjectLinking` from discovery until they match (`USERS-13`).
Full setup in [`backend/typescript/.env.example`](backend/typescript/.env.example).

## Microsoft sign-in (OIDC via Firebase — optional)

The auth modal ships a **"Continue with Microsoft"** button (Entra ID work
accounts + personal Microsoft accounts) alongside Google/GitHub. It is
**flag-gated OFF by default** so hosts without an Entra app never render a dead
sign-in path. Enabling it is two operator steps — an Entra app registration and
a build flag. (This is sign-in *identity*; connecting Microsoft 365 *data* —
Outlook drafts, OneDrive — is the separate Connections flow below.)

1. **Firebase console** → your project → *Authentication → Sign-in method →
   Add new provider → **Microsoft*** → Enable. Firebase displays the **callback
   URL** to register (`https://<project>.firebaseapp.com/__/auth/handler`) —
   copy it, and leave this tab open.

   > **Content-Security-Policy (ADR 1021).** The app's `frame-src` in
   > `firebase.json` admits `'self'` and two Google hosts, and **no
   > `https://*.firebaseapp.com` wildcard**, which would let any frame navigate to
   > any Firebase project, an attacker's included. If your
   > `VITE_FIREBASE_AUTH_DOMAIN` is the default `<project>.firebaseapp.com`,
   > add that **exact** origin (`https://<project>.firebaseapp.com`) to
   > `frame-src`, never a wildcard. If it is your own custom domain served by
   > the same Hosting site (recommended, see DEPLOY.md), `'self'` already covers
   > it. `npm run build` runs `frontend/react/scripts/check-auth-frame-src.mjs`, which fails on
   > a missing exact origin or on a Firebase wildcard.
2. **Entra admin center** ([entra.microsoft.com](https://entra.microsoft.com) →
   *App registrations → New registration*): name it, pick the supported account
   types (choose *"any organizational directory + personal Microsoft accounts"*
   for the broadest sign-in), and add a **Web** redirect URI = the Firebase
   callback URL from step 1.
3. On the new registration: copy the **Application (client) ID**, then
   *Certificates & secrets → New client secret* — copy the secret **Value**
   (shown once).
4. Back in the Firebase Microsoft provider dialog: paste the Application ID +
   secret → **Save**.
5. **Rebuild the SPA with the flag** — set `VITE_AUTH_MICROSOFT=true` (e.g. in
   `frontend/react/.env.production`), then
   `( cd frontend/react && npm run build )` and redeploy hosting. The button
   appears in the sign-in modal; the cross-provider account-link flow (same
   email on Google + Microsoft) is handled like the other OIDC providers.

## Connections (third-party app integrations)

**Connections** (ADR 0024) is a per-user / per-org credential broker for external
apps — Google Workspace, Slack, ServiceNow, Zoom (built-in), plus example RFC 0095
connection packs for Microsoft 365, Jira, Salesforce, Notion and Workday under
`examples/connection-packs/` — that feeds the existing MCP/HTTP/integration nodes. It lives at **Admin → Access & data → Connections**
(`/connections`). Two kinds of provider:

- **Token providers** (ServiceNow `api_key`, Zoom `bearer`) — **no host setup**. A
  user just pastes their API key / token on the Connections page; it's stored
  KMS-enveloped and scoped to them.
- **OAuth providers** (Google Workspace, Slack) — need a **one-time host OAuth app
  registration**. Until that's done the "Connect" button is greyed out (honest
  gating: `oauthConfigured: false`). You register an OAuth app with the provider,
  then give this host its **client id + secret** — either through the in-app
  operator panel (below) or env vars.

### Quick path: light up "Connect Google Workspace" (~10 minutes)

The most common first setup, end to end. (Generic per-provider details follow;
the demo host's operator runbook lives in
[`DEPLOY.md` § Configuring provider OAuth clients](DEPLOY.md#configuring-provider-oauth-clients-connections).)

1. [Cloud Console](https://console.cloud.google.com) → your project → *APIs &
   Services → Library*: enable the **Google Drive API**, **Google Calendar
   API**, and **Gmail API**.
2. *APIs & Services → OAuth consent screen* — direct link:
   [`https://console.cloud.google.com/auth/overview/create?project=<your-project>`](https://console.cloud.google.com/auth/overview/create?project=)
   — External; app name + support email; authorized domain = your host's
   domain. **Publishing status "Testing" is fine to start** — add yourself
   (and teammates) as test users; Google's full verification is only needed
   once external users are involved (Gmail/Drive are restricted scopes).
3. *Credentials → Create credentials → OAuth client ID → **Web application***.
   Authorized redirect URIs (exact) — add **both**: the host sends the first
   (the `/v1` callback, which it still forwards, ADR 0806) until you set
   `OPENWOP_OAUTH_REDIRECT_UNVERSIONED=true`, and the second after. Register both
   before flipping it:
   `https://<your-host>/api/v1/host/openwop-app/connections/google/callback`
   `https://<your-host>/api/host/openwop-app/connections/google/callback`.
   Tip: one client can carry several redirect URIs — add
   `…/connections/gmail/callback` on the same client if you also want the
   narrow draft-only `gmail` provider.
4. Copy the **Client ID** and **Client secret**.
5. In the app, signed in as a superadmin (a tenant in
   `OPENWOP_SUPERADMIN_TENANTS`): **Admin → Access & connections →
   Connections** → the **"OAuth client setup (operator)"** panel → pick
   *Google Workspace* → paste ID + secret → **Save**. No env vars, no
   redeploy — the Connect button enables immediately.
6. Verify: click **Connect Google Workspace**, complete consent, land back on
   Connections with the row `active`, then **Test** → green. This also
   activates the first-run vendor setup prompt and the template pre-flight's
   inline Connect buttons (they only appear when a provider is actually
   connectable).

### Configure an OAuth provider (two sides — provider + this host)

**1. Register an OAuth app with the provider.** Register **both** of these
**redirect URIs** (exact — the host builds the same paths). It sends the first
(the `/v1` callback, which it still forwards, ADR 0806) until you set
`OPENWOP_OAUTH_REDIRECT_UNVERSIONED=true`, and the second after; providers
accept several, so register both before flipping it:

```
https://<your-host>/api/v1/host/openwop-app/connections/<provider>/callback
https://<your-host>/api/host/openwop-app/connections/<provider>/callback
```

**Moving to the unversioned redirect URI (ADR 1194), per provider.** For each
provider id `<p>` with a client configured:

1. Copy both URIs from the **"OAuth client setup (operator)"** panel: *Registered
   now* (`…/api/v1/host/openwop-app/connections/<p>/callback`) and *Add next (for
   the v2 move)* (`…/api/host/openwop-app/connections/<p>/callback`). Copy them,
   never type them: the host builds them from `OPENWOP_OAUTH_CALLBACK_BASE_URL`.
2. Add the next URI **beside** the current one in the provider console. Keep
   both. One Google client that serves several ids (`google`, `gmail`,
   `bigquery`, `google-workspace`, …) needs both URIs **for each id** it serves.
3. Set `OPENWOP_OAUTH_REDIRECT_UNVERSIONED=true` (or upgrade to the release that
   makes it the default), then connect each provider once end to end.
4. Wait at least 10 minutes (a pending consent replays the URI it started with),
   then remove the `/v1` URI.

A provider that accepts only **one** redirect URI (GitHub OAuth App, and likely
Workday, NetSuite and Zoom's redirect URL; confirm in the console) cannot hold
both. Swap it to the next URI immediately before step 3; a consent started in the
last 10 minutes fails once with `redirect_uri_mismatch`. **Do not** register a
common-parent callback (e.g. GitHub's `…/connections/` prefix match) to cover
both: it widens a redirect match that must stay exact.

| Provider | Where | Scopes (read defaults · write re-consent) | Notes |
|---|---|---|---|
| **Google Workspace** (`google`) | [Cloud Console](https://console.cloud.google.com) → enable Drive/Calendar/Gmail APIs → *Credentials* → **OAuth client ID → Web application** | `drive.readonly`, `calendar.readonly`, `gmail.readonly` · `gmail.send`, `calendar.events` | Gmail/Drive are *restricted* scopes — set the OAuth consent screen to **Testing** + add yourself as a test user (full Google verification is only needed for public external users). |
| **Slack** (`slack`) | [api.slack.com/apps](https://api.slack.com/apps) → *Create New App* → **OAuth & Permissions** | `channels:read`, `channels:history` · `chat:write` | Client ID + Secret are on the app's **Basic Information** page. |

**2a. Give this host the credentials — the operator panel (recommended).** On the
**Connections** page, a superadmin sees an **"OAuth client setup (operator)"**
panel. It shows each provider's exact redirect URI to copy, takes the **Client ID**
and **Client Secret**, and the button goes live on save — **no env vars, no
redeploy**. The secret is sealed server-side (the BYOK envelope) and never shown
again. Superadmin = a tenant in `OPENWOP_SUPERADMIN_TENANTS` (or the admin bearer).
Set `OPENWOP_SUPERADMIN_REQUIRE_MFA=true` (default off, ADR 0969) to make a person
acting as superadmin hold a verified second factor; enable TOTP MFA on the identity
project and enroll every listed superadmin first. A single-factor operator then loses
the admin surfaces but keeps every feature (the plan-paywall exemption is unaffected).

**2b. …or env vars (the fallback).** The host also reads
`OPENWOP_OAUTH_<PROVIDER>_CLIENT_ID` / `…_CLIENT_SECRET` (provider upper-cased), so
a deploy can bind creds without the UI. Locally, drop them in
`backend/typescript/.env`; on Cloud Run, bind **incrementally** (`--update-*`, never
`--set-*`; keep the secret in Secret Manager) and set the two base URLs so the
redirect URI the host builds matches the one you registered:

```bash
gcloud run services update openwop-app-backend \
  --region us-central1 --project openwop-dev \
  --update-env-vars OPENWOP_PUBLIC_BASE_URL=https://app.openwop.dev,OPENWOP_OAUTH_CALLBACK_BASE_URL=https://app.openwop.dev/api,OPENWOP_OAUTH_GOOGLE_CLIENT_ID=<id>,OPENWOP_OAUTH_SLACK_CLIENT_ID=<id> \
  --update-secrets OPENWOP_OAUTH_GOOGLE_CLIENT_SECRET=<secret-name>:latest,OPENWOP_OAUTH_SLACK_CLIENT_SECRET=<secret-name>:latest
```

The UI-managed store takes precedence over env vars when both are set.

**Verify:** `curl https://<your-host>/api/host/openwop-app/providers` shows
`"oauthConfigured": true` for the provider, its **Connect** button enables, and the
consent round-trip returns you to `/connections` with the app connected. The token
is stored KMS-enveloped, scoped to the connecting user (or shared to an org for an
admin-managed connection); write access (e.g. Gmail send) is a separate re-consent.

## Claude Code (your own, in a chat tab)

Users can pair the Claude Code on their own machine with a workspace. It then opens as a
terminal tab in the AI chat, reads and adds to-dos over MCP, and sends its permission
prompts to the Inbox; workflows can also hand it tasks. A small companion,
[`@openwop/agent-host`](clients/agent-host/), connects out from the user's machine, and
their Claude credential never leaves it.

**Setup (users and operators): [`docs/CLAUDE-CODE-SETUP.md`](docs/CLAUDE-CODE-SETUP.md).**
It is off by default: enable it with `OPENWOP_CLAUDE_CODE_AT_OWN_RISK=true` plus the
`claude-code` toggle ([ADR 0785](docs/adr/0785-claude-code-local-agent-host.md)).

## API keys

People and tools that are not a browser — the OpenWOP CLI, scripts, CI — call a
workspace with an API key, created under **Access → API keys**. Scopes, expiry,
rotation, workspace rules, leak reporting and every operator setting are in
[`docs/API-KEYS.md`](docs/API-KEYS.md).

## Stripe payments (billing + the Connect seller marketplace)

White-label deployments that want paid plans, AI-token packs, storefront checkout,
or the two-sided **seller marketplace** (ADR 0385) drive everything through **one
Stripe account** you own. Without any of this configured the app runs in honest
demo mode (`demo:` sentinels, no live money) — configure it when you're ready.

### Configure (two sides — Stripe dashboard + this host)

**On the Stripe side:**

1. Create (or reuse) a Stripe account; copy a **secret API key** (`sk_live_…` /
   `sk_test_…`).
2. Add a **webhook endpoint** pointed at
   `https://<your-backend>/host/openwop-app/billing/webhook`, subscribed to:
   `customer.subscription.*`, `invoice.*`, `checkout.session.completed`,
   `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`,
   `payment_intent.succeeded`, `payment_method.attached/detached`, and (for the
   marketplace) `charge.refunded` + `charge.dispute.created/closed`. Copy its
   **signing secret** (`whsec_…`). The two `async_payment_*` events are required
   (ADR 0786): a purchase paid by a delayed method (ACH, SEPA) completes *unpaid*
   and is fulfilled only when `async_payment_succeeded` arrives.
3. **Marketplace only:** add a *second* webhook endpoint registration at the
   **same URL** with **"Listen to events on Connected accounts"** enabled
   (`connect=true`), subscribed to `account.updated`, `capability.updated`,
   `account.application.deauthorized`, `payout.paid`, `payout.failed`. Stripe
   gives this registration its **own signing secret** — copy it too. (One URL,
   one handler, two secrets — see ADR 0385's correction notes for why.)

**On this host** (secrets go through the BYOK store — superadmin
`POST /host/openwop-app/byok/secrets` with `{ credentialRef, value }`, or
bulk at boot via the `OPENWOP_BOOT_SECRETS='{"ref":"value"}'` env):

| Credential ref | Value |
|---|---|
| `billing:stripe-key` | the secret API key |
| `billing:webhook-secret` | the platform endpoint's signing secret |
| `billing:connect-webhook-secret` | the `connect=true` endpoint's signing secret (marketplace only) |

Then flip the toggles (Admin → Feature toggles): **`billing`** for
subscriptions/token packs, **`commerce-connect`** for the seller marketplace.
Optional env: `OPENWOP_CONNECT_PLATFORM_REGION` (ISO country of *your* Stripe
account, default `US` — v1 native marketplace payments are limited to sellers in
the same region; others use external payment links) and
`OPENWOP_STRIPE_API_VERSION` (pinned default `2025-12-15.clover`).

### Marketplace semantics you are opting into (ADR 0385)

- Sellers onboard as **Stripe Connect Express** accounts under YOUR platform
  account (Stripe hosts KYC/payouts); buyers pay by **destination charge** — the
  platform is the merchant of record and keeps a **10–15% application fee**
  (superadmin `PUT /host/openwop-app/commerce-connect/fee-config`, clamped,
  default 12%).
- **Both paid listing lanes are operator-approval-gated** (the superadmin
  approval queue on the Commerce Connect page); only free listings ship ungated.
- Under destination charges **the platform eats Stripe fees, refunds, and
  chargebacks**; creator recovery on refund is best-effort `reverse_transfer`.
  The operator console (orders, full refunds, the dispute/platform-loss ledger)
  lives on the Commerce Connect page for superadmins.
- Migrating from an existing platform? The superadmin importers preserve Stripe
  ids verbatim (`POST …/billing/import`, `POST …/commerce-connect/import`) so
  customers/subscriptions/sellers carry over with no re-onboarding.

Verify: `stripe trigger checkout.session.completed` (Stripe CLI) or a test-mode
checkout; the webhook route answers `202` and the order/subscription state
advances. A `503 not_configured` from the webhook means the signing secrets
aren't set yet.

What the webhook does with a verified event (ADR 0786):
- **Fulfilment reads the checkout this host created.** A token pack or one-time
  bundle is credited only for a Checkout Session this host minted (its tenant and
  price come from that record) and only when Stripe reports it `paid`. A session
  created elsewhere (a Payment Link, the dashboard) is ignored.
- **Subscription state is fetched from Stripe**, not taken from the event payload,
  because Stripe does not deliver events in order. `billing:stripe-key` must be set
  for this; without it the payload is applied as delivered and a warning is logged.
- **`409` from the webhook is expected and harmless**: another delivery of the same
  event is being processed, and Stripe will retry it. It is common during an
  add-then-retire endpoint cutover.
- **Only workspace owners and admins** (`host:billing:manage`) can start a checkout
  or open the billing portal; anonymous demo sessions cannot buy.
- **Prepaid AI tokens** are drawn at a discount for cached prompt tokens:
  `OPENWOP_MANAGED_CACHED_READ_WEIGHT` (0–1, default `0.2`, MiniMax-M3's cache-read
  ratio). The free daily cap still counts them at full weight.

> **⚠ `OPENWOP_BYOK_EPHEMERAL` gotcha — applies to ALL billing secrets.** Billing
> resolves `billing:stripe-key` / `billing:webhook-secret` **host-global** (no
> tenant scope). With `OPENWOP_BYOK_EPHEMERAL=true`, a scopeless/host-global ref
> resolves to **`null`** — so the Stripe key never loads, every checkout falls back
> to `demo`, and the webhook can't verify signatures, no matter where you set the
> secret. **Platform billing REQUIRES `OPENWOP_BYOK_EPHEMERAL=false`** (persistent
> BYOK; pair with `OPENWOP_BYOK_KMS_KEY` for encrypt-at-rest). Trade-off: this flips
> anon-tenant secrets from in-memory-ephemeral to KMS-persistent (still tenant-
> isolated). Set via `--update-env-vars` (never `--set-*`).

> **Where to set the secrets (in-app):** the **Secrets Vault** (`/access?tab=connections`
> → the "Secrets vault" card, superadmin) at **Host-global** scope — NOT the OAuth
> Connections broker on that same page (the Stripe key is BYOK *operator* config, not
> a Connection). The `POST …/byok/secrets` route and `OPENWOP_BOOT_SECRETS` env are
> the non-UI equivalents.

### Sell paid feature bundles (ADR 0419)

Beyond plans and token packs, the **Feature bundles** page (`/marketplace/bundles`)
is a paid store: buying a bundle turns its features ON for the workspace through
runtime entitlements (no download). It rides the same one Stripe account + `billing`
toggle above. Activation is pure operator config — reversible, and **inert until the
`billing` toggle is ON**.

> **CORRECTED 2026-10-14 (ADR 0892 Phase B) — the first sentence above was half
> true until now.** Buying a bundle granted the ENTITLEMENT and never turned a
> toggle on, so on a host where a bundle's features default off (CRM, since ADR
> 0892 Phase A) a buyer paid for features they could not see. Now a verified
> purchase (the billing `grant-started` transition) also turns the bundle ON for
> that workspace: its features plus their `dependsOn` closure, as per-tenant
> overrides. It is best-effort and never fails the webhook; a refusal (a killed
> feature, or a dependency the plan does not cover) is logged. A lapse leaves the
> overrides, and the plan gate shows the features locked; no data is deleted.
> A workspace owner/admin can also turn an entitled bundle on or off from the
> store card (FEATURES.md § "The admin screen").

1. **Mint one Stripe Price per bundle you sell** (recurring). A bundle is granted
   **per workspace, unlimited-seat** (one subscription unlocks it for the whole
   tenant), so price it **flat per workspace/month**, not per seat. (Competitive
   framing: this undercuts the per-seat CRM suites and the hub-stacking vendors who
   charge per module — a flat unlimited-seat bundle is the wedge.)
2. **Map prices → bundles + display copy** (operator env — money never lives in
   `bundles.json`):
   - `OPENWOP_BILLING_BUNDLE_PRICES={"price_…":"crm","price_…":"marketing"}`
   - `OPENWOP_BILLING_BUNDLE_DISPLAY={"crm":{"price":"$29","cadence":"/mo","blurb":"…"}}`
     — marketing copy only (never a Stripe id); an absent entry shows the label with
     no fabricated price.
   - `OPENWOP_BILLING_BUNDLE_ONETIME=["<bundleId>"]` for a buy-once unlock (default
     recurring).
3. **Make the paywall bite** by narrowing the plan so the sold features actually
   gate: `OPENWOP_BILLING_PLAN_FEATURES={"free":[…]}`. **The `priced ⟹ gated` rule:**
   the `free` allowlist MUST include every OTHER bundle's features and EXCLUDE the
   features of every bundle you price — else a priced bundle is free (dishonest) or a
   gated feature has no buy path (a permanent 403). Compute it from
   `distributions/bundles.json` (the allowlist = all bundle features minus the priced
   bundles'). Absent plan tiers stay unrestricted (`'*'`); until a plan is narrowed
   the entitlement gate is a no-op.
4. **Set `billing:stripe-key` + `billing:webhook-secret`** (Secrets Vault, host scope
   — mind the `OPENWOP_BYOK_EPHEMERAL` gotcha above) and flip the **`billing`** +
   **`marketplace`** toggles ON.
5. **Plan ladder, trials, grace and annual prices (ADR 0820 §5/§7)** — all optional;
   each defaults to the behaviour above:
   - **Plans reference bundles:** a `PLAN_FEATURES` entry may be `"bundle:<id>"`, e.g.
     `{"free":["bundle:content"],"pro":["bundle:content","bundle:agents","bundle:leadership"]}`.
     Prefer this to listing feature ids — a `bundles.json` change then moves the plan
     with it. An unknown bundle is ignored (logged), never a wider plan.
   - **Standalone bundles:** `OPENWOP_BILLING_STANDALONE_BUNDLES=["job-search"]` — sold
     only on their own. No plan grants them, even a plan left `"*"`; price them, or
     they are locked for everyone.
   - **Included-in-plan:** nothing to set. A bundle the tenant's plan already covers
     shows "Included in your plan" in the store and its checkout is refused (409).
   - **Trials:** `OPENWOP_BILLING_TRIAL_DAYS={"plan:pro":14,"bundle:crm":7}` (1–730
     days) — the first subscription of that plan/bundle starts as a Stripe trial.
   - **Dunning grace:** `OPENWOP_BILLING_PAST_DUE_GRACE_DAYS=7` keeps a `past_due`
     subscription entitled for 7 days from the failed payment (pair it with Stripe
     Smart Retries); `unpaid`/`canceled` still revoke at once. The billing page shows a
     banner with the end date. Default `0` = access drops at the first failed payment.
   - **Annual prices:** mint a yearly Stripe Price, list it in `BUNDLE_PRICES` beside
     the monthly one, and mark it `OPENWOP_BILLING_BUNDLE_PRICE_CADENCE={"price_crm_year":"year"}`.
     Add `"priceAnnual":"$290","cadenceAnnual":"/yr"` to that bundle's
     `BUNDLE_DISPLAY` entry — the store offers the yearly Buy only when the amount is
     published. Plans: `OPENWOP_BILLING_PLAN_PRICE_CADENCE` likewise
     (`POST …/billing/checkout {"plan":"pro","cadence":"year"}`).
   - **Tax, promotion codes and no-card trials (ADR 0890):** three Checkout options,
     each unset by default (the checkout is then exactly what it was before). Each takes
     a bare value (every plan and bundle) or a JSON object keyed `"*"`, `"plan:<tier>"`
     or `"bundle:<id>"`; a specific key beats `"*"`. They apply to plan and bundle
     checkouts, not token packs, and to NEW checkouts only — existing subscriptions
     keep the terms they were created with.
     - `OPENWOP_BILLING_CHECKOUT_TAX` = `none` | `automatic` | `managed`.
       `automatic` turns on **Stripe Tax**: Checkout requires a billing address and saves
       it onto the workspace's Stripe customer. You still need tax registrations and
       product tax codes in the Stripe Dashboard. `managed` turns on **Stripe Managed
       Payments**, where Stripe is the merchant of record and files the tax itself.
       Before you use it: accept the Managed Payments terms in the Dashboard, give each
       product an eligible tax code, and **test one checkout in a sandbox**. This host
       pins Stripe API `2025-12-15.clover`, and Stripe GA'd `managed_payments` in
       `2026-04-22.dahlia`, so the host logs a warning at boot until you have checked
       it (or set `OPENWOP_STRIPE_API_VERSION`). **Managed Payments does not support
       Connect.** Don't use `managed` on a Stripe account that also runs the
       commerce-connect storefront lane.
     - `OPENWOP_BILLING_ALLOW_PROMOTION_CODES` = `true` | `false` — a promotion-code
       field on the Checkout page. Create the coupons and promotion codes in Stripe.
     - `OPENWOP_BILLING_TRIAL_CARD` = `required` (default) | `if_required` — a trial
       starts without a card. If no card is added by the end of the trial, the
       subscription cancels and the webhook revokes the grant. This only has an effect
       where `OPENWOP_BILLING_TRIAL_DAYS` gives a trial, and a workspace still gets one
       trial per plan or bundle.
     - Example (Book AI selling its author suite under Managed Payments, with
       promotion codes and a 14-day no-card trial):
       ```
       OPENWOP_BILLING_TRIAL_DAYS={"bundle:bookai-author-suite":14}
       OPENWOP_BILLING_CHECKOUT_TAX={"bundle:bookai-author-suite":"managed"}
       OPENWOP_BILLING_ALLOW_PROMOTION_CODES={"bundle:bookai-author-suite":true}
       OPENWOP_BILLING_TRIAL_CARD={"bundle:bookai-author-suite":"if_required"}
       ```
       The key must name a bundle in that deployment's `distributions/bundles.json`.
   - **A "Start your trial" button (ADR 1097):** link any CTA (a CMS button, or a
     link from another site) to `https://<app-host>/start-trial?plan=<tier>` or
     `/start-trial?bundle=<id>`, optionally `&cadence=year`. A signed-out visitor signs
     in or creates an account and comes back to the same URL; a signed-in one sees the
     trial this workspace would get (from the knobs above) and continues to the normal
     Stripe Checkout. The page never claims a trial the checkout would not send: an
     unpriced target, no `TRIAL_DAYS` entry, a used trial, an existing plan, a missing
     Stripe key or the `billing` toggle OFF each get their own message and a link to
     the billing page, store or `/pricing`. Only an owner/admin (`host:billing:manage`)
     can start it, as with any checkout. Example: `TRIAL_DAYS={"plan:pro":7}` and a
     button to `/start-trial?plan=pro` gives "Start your 7-day free trial of Pro".
   - **Preflight every change:** `node scripts/check-billing-config.mjs --cloud-run
     <service> --region <r> --project <p>` (or with the vars in your shell) — it
     expands `bundle:` entries, enforces standalone bundles, validates every knob
     above, and exits 1 on a feature that is locked with no way to buy it.
6. **Smoke, then buy:** a bundle checkout MUST return `mode:"live"` (`demo` means the
   key didn't resolve — fix before arming); then buy with a Stripe test card
   (`4242 4242 4242 4242`) → the webhook grants the entitlement → the bundle's
   features unlock and the store flips to "Owned". Reversible any time by flipping
   `billing` OFF (everything back to `'*'`) or unsetting the env vars.

### Sell AI-credit packs (ADR 0821 D1/D7)

AI credits are one-time top-ups of the prepaid balance, used after the free daily
allowance and the plan's monthly credits; they never expire. The store
(`/marketplace/bundles`) shows them in an **AI credits** strip.

1. **Mint one one-time Stripe Price per pack** and map it to its size in token-
   equivalents: `OPENWOP_BILLING_TOKEN_PACK_PRICES={"price_…":1000000,"price_…":5000000}`.
   `OPENWOP_BILLING_TOKENS_PER_CREDIT` (default `1000`) converts tokens to the credits
   the store shows (1,000,000 tokens = 1,000 credits).
2. **Optional display copy:** `OPENWOP_BILLING_TOKEN_PACK_DISPLAY={"price_…":{"price":"$5","label":"Starter"}}`,
   keyed by pack price id. Without an entry, the store still lists the pack's credits
   but offers **no buy button** (a money action is never shown without its amount).
   A key that is not a configured pack price is ignored (logged).
3. The store reads `GET …/billing/token-packs` (billing toggle; no Stripe id on the
   wire: each pack has an opaque `packKey`) and buys with
   `POST …/billing/token-packs/<packKey>/checkout` (`host:billing:manage`); the server
   resolves the price. Fulfilment is the same paid-session credit as every pack.
4. `node scripts/check-billing-config.mjs` validates both env values (a display key
   that is not a pack price is an ERROR; a pack with no display price WARNs).

**Public pages after a lapse (ADR 0820 §7).** By default a tenant's public runtimes
(storefront, UCP, custom domains, funnels, pixels, webinar sign-ups, the dealer
partner portal, the docs site, podcast feeds) keep serving whatever the owner's
plan. Set `OPENWOP_BILLING_PUBLIC_LAPSE_GRACE_DAYS=<N>` to keep them up for N days
after the owner's entitlement ends, then answer with each lane's normal "not found".
An entitlement-store fault always serves; visitors are never refused for their own
state; unsubscribe, preferences, bounces, WhatsApp STOP/START and consent capture are
never affected. Whatever the knob, the storefront honours the `commerce` toggle.

## White-labeling (rebrand + redeploy as your own product)

The full recipe lives in **[`frontend/react/WHITE-LABEL.md`](./frontend/react/WHITE-LABEL.md)** — brand strings/assets via `VITE_BRAND_*` env vars, colors/typography via `src/brand/brand.css`, backend identity via `OPENWOP_*` env, and the enterprise lockdown recipe (SHELL-1: `VITE_BRAND_APP_GATE_MODE=sign-in` + `OPENWOP_DEPLOY_POSTURE=auth` + SSO). Verify with `scripts/check-branding.sh` before shipping.

The **native shells ship with the project** and follow the same seam (ADR 0291): the desktop app (`clients/desktop/`, Electron) is white-labeled through one `branding.json` (name, app id, icon, accent, hosts) and the iOS app (`clients/ios/`) through `project.yml` Info.plist keys — see each client's README § White-labeling. Both run in either **demo mode** (stock: a hosted-demo quick-connect on the setup screen) or **enterprise mode** (demo affordances removed; `lockedHost` pins the shell to your deployment, which the SPA's sign-in gate + backend `auth` posture then protect). Because the shells load the *server-served* SPA, your web re-brand is automatically the desktop/iOS re-brand — no second theming pass.

## Architecture

See [`ARCHITECTURE.md`](./ARCHITECTURE.md) for component diagram, boundary discipline, and the file-by-file map between this app and `MYNDHYVE-ON-OPENWOP-SHOULD-BE-ANALYSIS.md` §3.

## File map

```
openwop-app/
├── README.md                              # this file
├── ARCHITECTURE.md
├── backend/
│   └── typescript/
│       ├── Dockerfile                     # multi-stage Node 22-slim + esbuild
│       ├── package.json
│       ├── tsconfig.json
│       ├── vitest.config.ts
│       ├── src/
│       │   ├── index.ts                   # express bootstrap
│       │   ├── routes/                    # 7 route modules
│       │   ├── bootstrap/                 # 6 boot-time installers
│       │   ├── host/                      # HostAdapterSuite (14 slots)
│       │   ├── storage/                   # sqlite (default) + memory (tests)
│       │   ├── byok/                      # secret resolver + ephemeral run secrets
│       │   ├── observability/             # OTel tracer + cost emitter
│       │   ├── middleware/                # auth, traceContext, errorEnvelope
│       │   ├── packs/                     # tarball loader + signature verify
│       │   ├── executor/                  # node-module dispatch loop
│       │   └── types.ts
│       ├── conformance/                   # @openwop/openwop-conformance harness
│       ├── scripts/                       # local-dev helpers
│       └── test/                          # vitest unit + integration
└── frontend/
    └── react/
        ├── package.json
        ├── vite.config.ts
        ├── tsconfig.json
        ├── index.html
        └── src/
            ├── main.tsx
            ├── App.tsx
            ├── client/                    # @openwop/openwop wrappers
            ├── runs/                      # run lifecycle UI
            ├── streams/                   # SSE event stream view
            ├── interrupts/                # 4 kinds of interrupt renderers
            ├── byok/                      # key entry + policy explainer
            ├── discovery/                 # capabilities panel
            └── styles/
```

## Adding more languages or frameworks

The `backend/<language>/` and `frontend/<framework>/` shape is intentionally future-proof:

- A future Python Cloud Run reference: `backend/python/`
- A future Go AWS Lambda reference: `backend/go/`
- A future Vue frontend: `frontend/vue/`

When adding, mirror the structure (README + Dockerfile/build config + src/) and update the file map above.

## See also

- `plans/openwop-reference-app-plan.md` — the analysis this app was built from
- `examples/hosts/postgres/README.md` — the production-profile reference host
- `MYNDHYVE-ON-OPENWOP-SHOULD-BE-ANALYSIS.md` (in the MyndHyve repo) — the should-be guide that informed this app's scope
