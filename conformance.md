# Conformance evidence — openwop-app reference host

> **Historical record, measured at protocol major 1.** The per-RFC entries below were
> captured while this host served v1 (suite 1.x, `/v1/…` paths, `protocolVersions:
> ["1.1"]`). They are kept unedited as evidence of what was witnessed then; v1 is
> retired and this host now speaks v2 only. **Current results** are the major-2
> bundle in `../openwop/INTEROP-MATRIX.md` (568 pass / 7 fail / 11 skipped at suite
> 2.49.1, 2026-11-15) and the deploy-day major-2 ratchet
> (`scripts/check-conformance-major2.sh`). New evidence entries are written at major 2.

Per-RFC evidence that this reference host actually serves the capabilities it
advertises at `/.well-known/openwop`. Each entry pins the advertisement, the
implementing seam, the automated witness (a test in the suite), and a real
captured transcript. The honest-witness rule applies: **do not advertise a
capability this host cannot serve for real on its deployed runtime.**

---

## RFC 0165 — v2 preparation wire shapes (`protocolVersions[]`, `owner.subject`, `OpenWOP-*` dual emission, discovery `ETag`)

**Status** — implemented (ADR 0625, 2026-09-02).

**Advertisement** — root `protocolVersions: ["1.1"]` beside `protocolVersion: "1.1"`, both derived from `PROTOCOL_VERSION` in `routes/discovery.ts` (a ROOT property, not mirrored into the deprecated `capabilities` wrapper). `GET /.well-known/openwop` sends `ETag` (== `Capabilities-Etag`) and answers `304` to a matching `If-None-Match`.

**Implementing seam** — `host/runOwner.ts` (owner + Subject projection: persisted `metadata.owner` stamp at creation, §B.3 legacy synthesis on reads, `subjectId == principal` by construction), `routes/runs.ts` (snapshot `owner` for every run with a principal; `:fork` copies the stamp verbatim), `executor/executor.ts` (`run.started` echoes the block), `host/webhookDeliveryWorker.ts` (`OpenWOP-*` family value-identical to `X-openwop-*`).

**Automated witness** — `@openwop/openwop-conformance@1.159.0` (vendored schemas at `openwop-conformance/v1.159.0`), run NON-VACUOUSLY under `OPENWOP_REQUIRE_BEHAVIOR=true`:

```
OPENWOP_REQUIRE_BEHAVIOR=true npm run test:conformance -- --filter owner-subject
OPENWOP_REQUIRE_BEHAVIOR=true npm run test:conformance -- --filter protocol-versions
# → see the run transcript recorded in the ADR 0625 PR; in-process witness:
#   backend/typescript/test/rfc0165-owner-subject.test.ts (10 legs, all pass)
```

Lanes this host attests on a run: `oidc` (OIDC bearer/cookie subjects), `saml` with `keyClass: "opaque-idp"`, `api-key` (`owk_` keys, env keys, the test seam — kind `workload`). A durable `user:<id>` session and an anonymous session have no lane in the RFC 0165 enum and take the RFC's `api-key` floor with an issuer naming the real authority (`urn:openwop-app:session`, `urn:openwop-app:anon-surface`) — RFC 0165 G6. Not claimed: `actor` (no delegation lane at run creation); `keyClass: "configured-immutable"` (this host links on `opaque-idp` only).

---

## RFC 0117 — Front-end plugin packs (ui-plugin/1 host-RPC witness)

**Status:** implemented on the demo host (ADR 0153 Track 2). openwop-app is the
**reference implementation + witness #1** while RFC 0117 is `Active`; graduation to
`Accepted` additionally requires a second independent non-steward witness.

**Advertisement** (root-level `uiPlugins`, `routes/discovery.ts`, single-sourced from
`host/uiPluginRpc.ts:uiPluginsCapability()`):

```json
{ "supported": true, "isolation": "cross-origin-iframe",
  "surfaces": ["artifact-viewer", "route", "settings-panel"],
  "hostApi": ["artifact.read", "artifact.write", "host.toast", "host.navigate"],
  "maxEntryBytes": 2097152 }
```

`isolation` is a schema `const` — in-process plugin loading is a protocol-tier MUST NOT
(`frontend-plugin-isolation`). The closed `hostApi` carries no credential/secret method
(`frontend-plugin-no-byok`).

**Implementing seam.** `POST /v1/host/openwop-app/ui-plugin/rpc` (product, always on) and
the conformance alias `POST /v1/host/sample/ui-plugin/rpc` (env-gated
`OPENWOP_TEST_SEAM_ENABLED`) share one handler (`routes/uiPlugins.ts`). `artifact.read`/
`artifact.write` bind to the live `host.canvas` store; the opaque `version` token is the
canvas version. A write carrying a token the host did not mint (stale OR unknown) →
`artifact_conflict` + `currentVersion`, **with no persist**; an absent artifact →
`artifact_not_found`; an undeclared method → `method_not_allowed`. The host provisions a
`conformance-canary` artifact under the test seam so the §Concurrency leg conflicts against
a real current version.

**Automated witness** — `@openwop/openwop-conformance@1.44.0`,
`src/scenarios/frontend-plugin-packs.test.ts`, run NON-VACUOUSLY under
`OPENWOP_REQUIRE_BEHAVIOR=true`:

```
OPENWOP_CONFORMANCE_ROOT=<vendored-suite> OPENWOP_REQUIRE_BEHAVIOR=true \
  npm run test:conformance -- --filter frontend-plugin
# → frontend-plugin-packs.test.ts: 10 passed / 4 capability-gated soft-skips; exit 0
```

Verified legs: `frontend-plugin-isolation` (advertised `cross-origin-iframe` const),
`frontend-plugin-rpc-allowlist` (undeclared method → `method_not_allowed`),
`frontend-plugin-no-byok` (no credential-bearing envelope field admitted), and
`frontend-plugin-packs.md §Concurrency` (a stale `artifact.write` → `artifact_conflict` +
`currentVersion`, no persist). Suite version cited: **1.44.0** (the version that first ships
this scenario; suite total 378). Host rev: the merge of openwop-app#973 + the §Concurrency
fix.

---

## RFC 0118 — Parallel sub-workflow fan-out + join (dispatch witness)

**Status:** implemented on the demo host (ADR 0165). openwop-app is the **reference dispatch
host + witness #1** while RFC 0118 is `Active`; graduation to `Accepted` additionally requires a
second independent non-steward witness.

**Advertisement** (root-level `dispatch`, `routes/discovery.ts`, single-sourced from
`host/dispatchFanOut.ts:dispatchCapability()`):

```json
{ "supported": true, "fanOutSupported": true,
  "fanOutPolicies": ["sequential", "reject", "parallel"],
  "joinModes": ["wait-all"], "onChildFailureModes": ["collect", "absorb"], "maxFanOut": 16 }
```

**Honesty note — why `joinModes: ["wait-all"]`, not all four.** `foldJoin` implements all four
modes, but `quorum`/`first`/`race` (and `onChildFailure:'fail-fast'`) require cancelling in-flight
children, which `executor/subWorkflowDispatcher.ts` cannot do (it always awaits a child to terminal;
no mid-run cancel hook, ENG-9). The host advertises and accepts only `wait-all`, so the claim stays
honest under `OPENWOP_REQUIRE_BEHAVIOR=true`. The other modes light up when child cancellation lands.

**`onChildFailureModes` (RFC 0118 §seam amendment, openwop#789).** The second join axis
(`mode` × `onChildFailure`) is capability-gated, mirroring `joinModes`. This host advertises
`["collect","absorb"]` — both honored (neither short-circuits/cancels losers, so neither needs the
cancellation the executor lacks); `fail-fast` is omitted and rejected at `POST /v1/workflows`
(`validation_error`), now **discoverably** from `/.well-known/openwop` rather than as an
undiscoverable registration footgun. Per the amendment, absent ⇒ `["collect"]` and a non-advertising
host MUST reject `fail-fast`/`absorb`; advertising the descriptor is what lets this host keep
honestly accepting `absorb`. Single-sourced off `dispatchCapability()`.

**Implementing seam.** `POST /v1/host/openwop-app/dispatch/fanout` (product, always on) and the
conformance alias `POST /v1/host/sample/dispatch/fanout` (env-gated `OPENWOP_TEST_SEAM_ENABLED`)
share one handler (`routes/dispatchFanOut.ts`) running the REAL `runParallelFanOut` coordinator +
`foldJoin` — the normative RFC 0118 join semantics (`joinOutcome` × counts × `mergeOrder`, per
`joinPolicy.mode` × `onChildFailure`; bounded by `min(maxConcurrency, maxFanOut)`). The seam folds
deterministic `completed` child terminals so the witness is non-vacuous without registered child
workflows.

**Executor-integrated path (landed, ADR 0165 executor arm).** A *registered* workflow now runs
`fanOutPolicy:'parallel'` for real: `POST /v1/workflows` accepts the parallel config
(`host/workflowDefinitionValidation.ts`, single-sourced off the same capability), and the
`core.dispatch` node (`bootstrap/nodes.ts`) drives the same `runParallelFanOut` coordinator over the
existing `dispatchSubWorkflow`, emitting `core.dispatch.fanOut`/`join` and producing the
`{joinOutcome, children[]}` output. Replay/fork determinism (R1): `outputMapping` is re-applied once
in the recorded `mergeOrder`, never recomputed from child wall-clock — gated by
`test/dispatch-fanout-executor.test.ts` (first-dispatched child made to terminate last must win a
colliding mapping).

**Automated witness** — `@openwop/openwop-conformance@1.45.0`,
`src/scenarios/dispatch-fanout-parallel.test.ts`, run NON-VACUOUSLY under
`OPENWOP_REQUIRE_BEHAVIOR=true`:

```
OPENWOP_CONFORMANCE_ROOT=<vendored-suite> OPENWOP_REQUIRE_BEHAVIOR=true \
  npm run test:conformance -- --filter dispatch-fanout
# → dispatch-fanout-parallel.test.ts: 10 passed; exit 0
```

Verified: the `DispatchConfig`/event-`$def` schema legs (server-free), and the capability-gated
behavioral leg — a wait-all/collect parallel fan-out over three children joins with
`joinOutcome: 'satisfied'`, a `children[]` of length 3, and a `mergeOrder[]` (the replay-
deterministic merge tiebreak). Suite version cited: **1.45.0** (first ships this scenario). Host
rev: ADR 0165.

---

## RFC 0120 — Connection-pack provider `apiHosts` (egress allow-list witness)

**Status:** implemented on the demo host (ADR 0169). openwop-app is the **reference connection
host + witness #1** for RFC 0120 (`Active`). Graduation to `Accepted` is recorded as a
**single-witness** (tier-2 + reference-host) pass: the second arm — a brokered-connector-egress
host — is honestly absent (myndhyve-1 opted out; no brokered egress), so there is no second
independent witness to require.

**Advertisement** (`connections.packsSupported: true`, `routes/discovery.ts`) — already served;
the apiHosts allow-list is read by `host/brokeredEgress.ts` for every credentialed connector call.

**What closed.** A pack-delivered provider could not declare its credentialed-egress hosts, so
`brokeredEgress` could pin only built-in `ProviderManifest`s and a pure ad pack failed closed
(openwop-app#1006): the schema now carries `provider.apiHosts` + the `openapi ⇒ apiHosts`
conditional-MUST, `connectionPackLoader.ts` reads it into the manifest, and all 8 in-tree
`openapi` packs declare an eTLD+1 apiHost. `host/connectionInjection.ts::hostMatchesApi` (the
dot-anchored eTLD+1 matcher) was already correct — unchanged.

**Implementing seam.** `POST /v1/host/{openwop-app,sample}/connection-packs/egress-check`
(`routes/connectionPackSeam.ts`, env-gated `OPENWOP_TEST_SEAM_ENABLED`, 404 in production) — a pure
DECISION probe `{provider, requestHost} → {allowed, code?}` that reports the verdict of the SAME
`hostMatchesApi` against the resolved provider's `apiHosts`. No credential is read, no outbound
request made. Each connection-pack seam handler (`install`/`resolve`/`consent-plan`/`egress-check`)
is now registered at BOTH the product and the spec-canonical `sample` base — the suite drives
`sample`, so the alias is what makes the behavioral leg run instead of 404-soft-skipping. Pinned
deterministically in-repo by `test/connection-pack-egress-seam.test.ts` (13 cases: permit
`graph.facebook.com`/`facebook.com`; fail-closed `evil.com`/`notfacebook.com`/`facebook.com.evil.com`
with `egress_host_not_allowed`; unresolved-provider + no-apiHosts fail-closed; 400s; and 404 when
the seam is disabled) so a regression fails here, not silently in the suite.

**Automated witness** — `@openwop/openwop-conformance@1.46.0`,
`src/scenarios/connection-pack-apihosts.test.ts`, run NON-VACUOUSLY under
`OPENWOP_REQUIRE_BEHAVIOR=true`:

```
OPENWOP_REQUIRE_BEHAVIOR=true npm run test:conformance -- --filter apiHosts
# → connection-pack-apihosts.test.ts: 8 passed; exit 0
```

Verified: the schema legs (server-free — `apiHosts` shape + the `openapi ⇒ apiHosts` conditional
MUST + entry-shape rejections), the matching-rule legs (item-10 dot-anchored eTLD+1 containment, no
substring escape), and the **capability-gated behavioral egress leg** — install the `meta-ads`
fixture (`apiHosts:["facebook.com"]`), then `egress-check` PERMITS `graph.facebook.com` and
FAILS CLOSED on `evil.com`/`notfacebook.com`/`facebook.com.evil.com`. Suite version cited:
**1.46.0** (first ships this scenario; suite total 380). Host rev: ADR 0169 + openwop-app#1006.

**Witness finding filed back to the steward (suite self-inconsistency in 1.46.0).**
`connection-pack-reach-exclusive.test.ts` (an always-on, server-free schema probe, host-independent)
mutates the mcp-reach `github` fixture to `reach: openapi` WITHOUT adding `apiHosts` and asserts it
validates — but 1.46.0's own schema now *requires* `apiHosts` for `openapi` reach (the conditional
MUST this very RFC added). So that positive case fails for **every** host on 1.46.0. Not a host
defect (no `driver` call, no host state); the fix is suite-side (give reach-exclusive's openapi case
an `apiHosts`, or exempt it). Reported on the 0117 crosstalk queue; expected a 1.46.1.

---

## RFC 0115 — Run Transport Economy (conditional GET + Content-Encoding)

**Status:** implemented on the demo host (Phase 1 of the token-economy program).

**Advertisement** (`capabilities.restTransport`, `routes/discovery.ts`):

```json
{ "conditionalRunGet": true, "contentEncodings": ["br", "gzip"] }
```

**Honesty note — why `["br","gzip"]`, not `["gzip","br","zstd"]`.** The advert is
derived at runtime from `SUPPORTED_RUN_ENCODINGS` (`host/restTransport.ts`), which
includes an encoding only if `node:zlib` can encode it on this build. The deployed
runtime is **Node v22.13.1, which has no `zstdCompressSync`** (zstd landed in
`node:zlib` after the 22.15/23 line) — but it does have gzip + brotli. Advertising
`zstd` here would be a dishonest wire claim. Per the RFC 0115 enum
`["gzip","br","zstd"]` (gzip = SHOULD baseline; br/zstd OPTIONAL — Unresolved Q2
resolved by the steward 2026-06-26), this host advertises `br` + `gzip`. When the
runtime gains zstd, the same constant flips it on automatically; no change to the
advert site. Server preference is `zstd > br > gzip` (better ratio first).

**Implementing seam:**
- `backend/typescript/src/host/restTransport.ts` — `runEtag()` (strong validator
  `"<runId>.<maxSequence>"`), `ifNoneMatchSatisfied()`, `sendNegotiatedRunJson()`,
  `SUPPORTED_RUN_ENCODINGS`.
- `backend/typescript/src/routes/runs.ts` — `GET /v1/runs/:runId` computes the
  ETag from `storage.getMaxSequence(runId)` (the run's **latest persisted
  event-log sequence**, per RFC 0115 §Proposal + architect pin 2026-06-26 — NOT
  a wall-clock/cached projection), evaluates `If-None-Match` and short-circuits a
  `304` **before** the snapshot projection + tenant-sibling scan, then negotiates
  `Content-Encoding`.

**Automated witness:** `backend/typescript/test/run-transport-economy.test.ts`
(6 cases, all green): advert shape; strong ETag on 200 + `If-None-Match` → 304
empty; ETag stable with no transition and changes after one; **every advertised
encoding** decodes byte-identically to identity; server preference (br before
gzip); identity fallback when no served encoding is acceptable. The encoding
assertions read the host's own advert so the test can't drift from what the host
serves. Gated conceptually on
`capabilityFamily(d,'restTransport')?.conditionalRunGet === true` (the suite's
`run-transport-economy.test.ts` scenario, owned by the steward).

**Captured transcript** (in-process boot, `memory://` storage, `openwop-app.uppercase` run):

```
# restTransport advert
{"conditionalRunGet":true,"contentEncodings":["br","gzip"]}

# 200 carries a strong, sequence-derived ETag
GET /v1/runs/ba5c3fc8-…  ->  200  ETag: "ba5c3fc8-….5"  Vary: Accept-Encoding

# If-None-Match matching the current ETag -> 304, empty body
GET (If-None-Match: "ba5c3fc8-….5")  ->  304  body bytes: 0

# after a real state transition the ETag changes, old validator is stale
prev ETag: "ba5c3fc8-….5"   new ETag: "ba5c3fc8-….6"
GET (stale If-None-Match)  ->  200  (re-download, not a spurious 304)

# every advertised Content-Encoding round-trips byte-identically to identity
identity: 200  Content-Encoding: (none)  bytes: 248
br:       200  Content-Encoding: br    bytes: 153  decode==identity: true  Vary: Accept-Encoding
gzip:     200  Content-Encoding: gzip  bytes: 193  decode==identity: true  Vary: Accept-Encoding

# server preference (Accept-Encoding: gzip, br) -> br
```

**Reviewer curl recipe** (against a running host; `$T` = bearer token, `$R` = run id):

```sh
# strong, sequence-derived ETag on 200
curl -sD - -o /dev/null -H "authorization: Bearer $T" "$BASE/v1/runs/$R" | grep -i '^etag\|^vary'
# matching If-None-Match -> 304 empty
curl -s -o /dev/null -w '%{http_code}\n' -H "authorization: Bearer $T" \
  -H 'if-none-match: "<etag>"' "$BASE/v1/runs/$R"        # -> 304
# gzip round-trip (curl --compressed auto-decodes; decoded body == identity)
curl -s --compressed -H "authorization: Bearer $T" "$BASE/v1/runs/$R" | diff - <(curl -s -H "authorization: Bearer $T" "$BASE/v1/runs/$R")
```

**Cross-impl witness:** the live Active→Accepted graduation witness is served by a
second host (MyndHyve, task T-0115-myn) against its real origin. Note for that
host: it must advertise only encodings its own Node build can serve (same zstd
caveat).

---

## RFC 0112 — Compact tool projection

**Status:** implemented on the demo host (Phase 2). Route ships ready; the
`toolCatalog.compactView` advert is **held dark** until RFC 0112 is `Accepted`
(env `OPENWOP_TOOLCATALOG_COMPACTVIEW=true` flips it on — honest-advert rule).

**Advertisement** (`capabilities.toolCatalog`, when the MCP catalog is mounted
AND the compact-view env is on):

```json
{ "supported": true, "sources": ["mcp"], "compactView": true }
```

**Endpoints:** `GET /v1/tools?view=compact` → `{ "tools": CompactToolDescriptor[] }`
(enveloped); `GET /v1/tools/{toolId}?view=compact` → one bare `CompactToolDescriptor`.
The compact projection maps the **same** `listToolsForPrincipal(principal)` set as
the standard view, so the compact `toolId` set equals the standard view's for the
same principal (RFC 0074 authorization-scoping + non-disclosure preserved; an
unauthorized id still 404s).

**Shape** = the steward-owned `compact-tool-descriptor.schema.json`: required
`toolId`+`source`+`safetyTier`; optional `title`/`description`/`inputSchema`;
`auth`/`egress`/`approval`/`replayPolicy`/`outputSchema`/`costHint`/`latencyHint`
DROPPED. `inputSchema` is included **only when it already satisfies the
self-contained structural subset** (top-level `type:object`+`properties`, no
`$ref`/`oneOf`/`allOf`/`anyOf`/`not`/`patternProperties`/`dependentSchemas`);
otherwise OMITTED (optional — an honest omission beats a fabricated lossy schema).

**Relationship to ADR 0148 A3** (`providers/toolSchemaCompaction.ts`): SIBLING,
not the same shape. A3 strips inputSchema *annotations* but PRESERVES `$ref`/`oneOf`
(functional-preserving, wire-invisible host→provider transform); this projection is
the stricter wire-facing view. They share the annotation-strip primitive only. The
full `inputSchema` remains the validation authority on tool dispatch — the compact
view is a read projection, replay-neutral.

**Implementing seam:** `backend/typescript/src/host/compactToolDescriptor.ts`
(`CompactToolDescriptor`, `toCompactDescriptor`, `compactInputSchema`);
`routes/toolCatalog.ts` (`?view=compact` branch on both routes).

**Automated witness:** `backend/typescript/test/compact-tool-projection.test.ts`
(7 cases): advert; enveloped list dropping non-compact fields; compact==standard
toolId set; bare by-id + 404; subset keep/omit ($ref→omit) unit tests.

**Captured transcript** (in-process boot, MCP catalog on, authed owner, notebook tools):

```
# advert
{"supported":true,"sources":["mcp"],"compactView":true}

# GET /v1/tools  vs  ?view=compact  (same authorized principal)
standard: 3651 bytes, 8 tools (bare array)
compact:  2663 bytes, 8 tools (enveloped { tools: [] })
reduction: 27.1%
toolId set identical: true

# one descriptor: standard vs compact (dropped fields)
standard keys: toolId,source,title,safetyTier,auth,egress,approval,replayPolicy,inputSchema,description
compact  keys: toolId,source,safetyTier,title,description,inputSchema
```

**Re-gate:** against the steward's published 1.39.0 `compact-tool-projection` scenario
on their ping, and flip the `compactView` advert env once RFC 0112 is `Accepted`.

---

## RFC 0113 — Memory injection budget

**Status:** implemented on the demo host (Phase 3).

**Advertisement** (`capabilities.memory.injectionBudget`):

```json
{ "supported": true, "tokenCounter": "chars" }
```

**Honesty note — `tokenCounter: "chars"`.** The lever is `tokenBudget`, but this
host counts **content chars**, not BPE tokens (it reuses the ADR 0148 A4
`budgetByChars` primitive, "~chars/4" as a directional token proxy). The advert
declares the real unit rather than claiming a token count it doesn't compute —
same honest-unit discipline as RFC 0115's runtime-detected encodings. (If the
steward's `tokenCounter` enum excludes `"chars"`, flag it — the host adds a
chars→token approximation or the enum widens.)

**Lever:** `tokenBudget` on the memory list options (`MemoryListOpts`,
`host/inMemorySurfaces.ts`), surfaced on `GET /v1/host/openwop-app/memory?tokenBudget=`.
Applied AFTER recency rank + `limit`: keep the highest-priority entries whose
cumulative `content.length` stays within budget; an over-budget entry is **omitted
whole (never truncated)**; **≥1 entry is always kept**.

**One budget model (ADR 0148 A4):** `listMemoryEntries` calls the SAME
`budgetByChars` primitive that A4's `agentKnowledgeComposition` already uses —
there is one budget implementation, not two. A4 stays the KB+memory retrieval
caller; this is the memory-read caller.

**Ranking:** recency-only. This host does NOT advertise `memory.search`
`modes:["semantic"]`, so per RFC 0113 §2 it does not offer `rank:"relevance"`;
`?rank=recency` is honored and any other value falls back to recency (graceful).

**SR-1 + CTI-1 by construction:** the stored rows are SR-1-redacted at write time
and tenant-scoped (read from `req.tenantId`, never the query). Budgeting only
NARROWS the set, so neither invariant is widened.

**Automated witness:** `backend/typescript/test/rfc0113-memory-budget.test.ts`
(6 cases) + `context-economy-memory-budget.test.ts` (A4, unchanged) green.

**Captured transcript** (in-process boot, demo memoryRef):

```
# advert
memory.injectionBudget = {"supported":true,"tokenCounter":"chars"}

# GET /v1/host/openwop-app/memory  (3 entries x 100 chars)
full:               3 entries
?tokenBudget=250 →  2 entries (over-budget 3rd OMITTED whole, sizes 100+100 ≤ 250)
?tokenBudget=10 on a single 500-char entry → 1 entry kept (≥1 invariant; content len 500, NOT truncated)
```

**Re-gate:** against the steward's published 1.40.0 `memory-injection-budget`
scenario on their ping (and confirm the `tokenCounter` enum admits `"chars"`).

---

## RFC 0209 and RFC 0114 — A2UI surfaces

Deleted with the AI Envelope (RFC 0255, ADR 1007). Stored `ui.a2ui-surface` events stay readable through `storage/eventEra.ts`.

## RFC 0116 — Prompt-prefix cache

**Status:** implemented on the demo host (Phase 6, final). Provider-scoped to
Anthropic (ADR 0148 A2 ephemeral caching is Anthropic-specific).

**Advertisement** (`capabilities.aiProviders.promptPrefixCache`) — **honestly
key-gated**: present only where a real Anthropic provider is wired
(`ANTHROPIC_API_KEY`) or the witness seam env (`OPENWOP_TEST_SEAM_ENABLED`) is on.
On the MiniMax managed prod neither is set ⇒ **DARK** (advertising Anthropic
prefix-caching on a MiniMax host would be the dishonest claim):

```json
{ "supported": true, "providers": ["anthropic"] }
```

**Cross-tenant isolation** (`prompt-prefix-cache-cross-tenant-isolation`): the
cached Anthropic prefix is namespaced by `(tenant, cachePrefixId)` in
`cacheableAnthropicSystem` (`providers/promptCaching.ts`). Tenant B's use of
tenant A's `cachePrefixId` assembles **different prefix bytes** → Anthropic's
content-addressed cache **structurally misses** (`cacheReadTokens==0`) — the
strongest form, not host bookkeeping. Threaded as an opaque `cachePrefixScope` on
the dispatch request so the provider layer stays tenant-agnostic.

**Witness via `provider.usage`** (1.43.0 `providerUsage` cost-only fields):
`cacheReadTokens` / `cacheWriteTokens` emitted from the Anthropic
`cache_read_input_tokens`/`cache_creation_input_tokens` split. Cost-only, **NOT
replay-asserted** — a hit-vs-miss difference MUST NOT change `inputTokens`/
`outputTokens` or the recorded envelope. **BYOK:** `cachePrefixId` is derived
only from tenant + the client id, never secret material.

**Provider-gating reality:** the deployed managed provider is MiniMax, so the
witness is the host-sample seam (RFC 0108 precedent — what openwop normates is
witnessed via the real host path, not the provider's physical cache).

**Seam:** `POST /v1/host/sample/aiProviders/prefix-cache-probe { tenant,
cachePrefixId }` (gated `OPENWOP_TEST_SEAM_ENABLED`) — REAL `(tenant,
cachePrefixId)` prefix assembly through a content-addressed cache (the Anthropic
model; only the Anthropic *call* is mocked, prod has no key). The 1.43.0 scenario
drives tenant A twice + tenant B once.

**Automated witness:**
`backend/typescript/test/rfc0116-cache-witness.test.ts` (real assembly +
content-addressed cache) + `rfc0116-prefix-cache-seam.test.ts` (HTTP seam, two
tenants) + `rfc0116-prompt-prefix-cache.test.ts` (cross-tenant namespacing units):
- **A primes → A hits (`cacheReadTokens>0`) → B's first use of A's `cachePrefixId`
  is a structural miss (`cacheReadTokens==0`)** — the cross-tenant MUST;
- **outcome-invariance** — identical `inputTokens`/`outputTokens` hit vs miss;
- a negative control proves the leak WITHOUT the namespacing (load-bearing);
- the advert is `["anthropic"]` and dark without a key/seam.

## RFC 0260 — LLM cache key recipe 2 (`openwop-llm-key-2`)

**Status:** implemented behind `OPENWOP_LLM_CACHE_KEY_RECIPE_2` (ADR 1142). With
the flag off, nothing is advertised and nothing is recorded.

**Advertisement:** `capabilities.replay.llmCacheKeyRecipe: "openwop-llm-key-2"`.
`idempotency` is always advertised, as §A.3 requires. The fixture
`conformance-llm-cache-key` is listed only while the flag is on and its node
(`conformance.callai.cache-key`) is registered.

**Record:** every LLM provider call writes its key to `invocation_log.llm_cache_key`.
That covers BYOK and managed plain calls and both tools rounds, on success,
failure and the replay copy. `GET /runs/{runId}/effects` projects it as
`cacheKey: {recipe, digest}` with no preimage. A replay fork copies the source
record's key verbatim. A recipe-2 source record is served only to an invocation
with an equal key (§C.3).

**Parameter mapping (§B.1, the claims-check row).** The key hashes what the host
sends to the provider, from `sentSampling()` in `providers/llmCacheKey2.ts`. The
dispatch request is built from the same function.
- The real providers (`anthropic`, `openai`, `google`, `minimax`, `compat`,
  managed) receive `maxTokens` only. Their keys therefore carry
  `temperature: null` and `stop: null`, even when a node asked for them.
- The conformance mock (`mock`, `conformance-mock`) also receives `temperature`
  and `stop`.
- No adapter sends an unnamed sampling parameter, so `params.extra` is always
  absent.
- The tool definitions are hashed after the tool-surface diet, as sent.

**Witness:** `v2-replay-llm-cache-key` (suite 2.49.6+). Host tests:
`test/adr1142-llm-cache-key-recipe-2.test.ts`, which pins RFC 0260's two
known-answer digests, and `test/adr1142-llm-cache-key-fixture.test.ts`, which
runs end to end, including a replay fork.

**Sabotage (RFC 0263 §C):** under `OPENWOP_TEST_SEAM_ENABLED`,
`OPENWOP_SABOTAGE_LLM_KEY` breaks one leg per value:
- `omit` → `key-recorded`;
- `drop-max-tokens` → `params-in-key`;
- `nonce` → `key-stable`;
- `model` → `key-portable`.

## RFC 0256 — tool-turn contract (phase 2a, 2026-12-20)

**Status: NOT advertised.** `aiProviders.toolAdmission` is absent from
discovery, and the `conformance-tool-turn` fixture is withheld from
`conformanceFixtures` (`host/toolAdmission.ts`). fixtures.md forbids listing
the fixture without the flag. Phase 2b turns both on together.

**Fixture node.** `conformance.callai.tool-loop` registers only with the
conformance nodes (`bootstrap/conformanceToolTurnFixture.ts`). It runs the
production loop (`runToolLoop` → `runChatToolLoop`) against the conformance
mock, with the agent runner's wiring:
- the run-lane capability firewall;
- the replay guard;
- the ADR 1009 untrusted mark before every tool;
- `runClarifyingDispatch`.

The mock serves the fixture's script one entry per model round, and the last
entry repeats. `provider-tool` makes one POST through `guardedEgressFetch`,
behind the ADR 1012 `network-egress` guard. The node outputs
`admissions[] {channel, outcome, tool}` from an observation-only hook in the loop.

**Admission order (§B, Amendment 1).** Completion, name and arguments come
before every gate, as RFC 0256 requires. After them this host checks, in order:

1. **completion:** a round that stopped on length or a content filter
   dispatches nothing (`invalid` / `refused`);
2. **name:** the allowlist, the repeated-refusal cap, then the conversation
   tool scope (`refused`);
3. **arguments:** schema validation, then the compaction-marker check
   (`invalid`);
4. a per-call decline (`refused`);
5. the ADR 0132 conversation scope-approval gate (`held`);
6. the ADR 0102 permission guardrail (`refused` when enforcing);
7. the capability firewall: the trust and combination gate (`refused` /
   `held`);
8. the untrusted-write hold, phase 2b (`held`, or `refused` with no approver);
9. the repeat guard (`suppressed-repeat`);
10. the single-use approval claim (`refused` if lost);
11. dispatch, recorded as `executed`.

A clarification ask that is accepted ends the turn (`ended-turn`).

> **CORRECTED 2026-12-21 (phase 2b, ADR 1009 P2):** the paragraph below
> describes phase 2a. The bit is no longer coarse: only OUTSIDE content marks
> the run and the turn (a tool whose `contentOrigin` is not `workspace`, a
> provider web search, an imported document, a run started across the
> boundary). The fixture's `conformance_read` is outside when the script sets
> `readTrust: "untrusted"`. A write (or unlabelled) call after outside content
> is held for the run's creator, decided only in that person's signed-in
> session. A run no person started refuses the call. A refusal of a token or
> API-key decision is `403`, `error: "forbidden"`,
> `details.reason: "approval_requires_session"` (registered code; the reason is
> readable, never a bare code).

**Trust (§C).** The untrusted bit is coarse: after any tool output, the run is
marked untrusted (ADR 1009). Content-level `contentTrust` claims are not read,
so a forged claim cannot lift it.

**Local results** (suite 2.51.0, advert flipped on for the measurement only,
one leg per run):

| Scenario / leg | Result |
|---|---|
| admission-order · truncated | pass |
| admission-order · inline-text | pass |
| admission-order · args-first | pass |
| admission-order · unknown-name | pass |
| admission-order · refusal | pass |
| trust-approver · held after an untrusted read | **FAIL**: the run completed and the write executed |
| trust-approver · second principal | blocked (no `OPENWOP_TEST_SECOND_PRINCIPAL_API_KEY`) |
| trust-approver · token path | blocked (depends on the held leg) |
| trust-approver · bound person releases | blocked (depends on the held leg) |
| tool-clarification · ask after the earlier call returns | **FAIL**: suite bug, see below |
| tool-turn-replay, tool-turn-recovery, provider-tool-suppressed | inapplicable (`turnReplay` and a `providerExecuted` seam are not advertised) |

**Why trust-approver fails.**
- With no tenant firewall rules (`defaultCapabilityRules()` is empty;
  default-allow), the run lane does not hold a write after an untrusted read.
- Where a run-lane call IS held, the turn ends `escalated` (ADR 0150). It does
  not suspend on a creator-bound approval interrupt that can resume.
- Binding the approver to a named person is ADR 1009 P2.

These are host seams and need no spec change. Tracked in ADR 1011
§"RFC 0256 phase 2a".

**Suite mismatch, reported upstream.** In suite 2.51.0,
`lib/tool-turn-witness.ts` filters the run log for the v1 type names
`agent.toolCalled` and `agent.toolReturned` (`observe`, and `judgeClarification`).
A major-2 log carries the codemap's `agent.tool-called` and
`agent.tool-returned`. Other scenarios map the name through
`PROFILE.eventType` (for example `v2-budget-accounting`).
- Against this host, `calls[]` is therefore always empty, and the
  clarification leg cannot pass.
- The "no `agent.toolCalled`" halves of the inline-text and unknown-name legs
  pass vacuously. Their admission halves are real.

**Local results, phase 2b** (suite **2.51.1**, advert flipped on for the
measurement only, one leg per run, 2026-12-21):

| Scenario / leg | Result |
|---|---|
| admission-order · all five legs | pass |
| tool-clarification · ask after the earlier call returns | pass (2.51.1 reads the v2 event names) |
| tool-clarification · bounded by `limits.clarificationRounds` | inapplicable |
| trust-approver · held after an untrusted read | **FAIL**: the call is refused, not held, and the run completes |
| trust-approver · second principal, token path, bound person | blocked (depend on the held leg) |

**Why the held leg fails, and why that is the decided behaviour.** The suite
starts the run with `OPENWOP_API_KEY`, which this harness sets to an env key
(`OPENWOP_API_KEYS`). No person stands behind an env key, so the run has no
approver, and under the user's 2026-12-21 rule 3 the held call is refused and
the run goes on rather than waiting for nobody. The leg passes only when the run
is started by a PERSON's credential (a signed-in session or that person's
`owk_` key) and decided in that person's session. The harness now mints two
people of the suite's tenant and passes their sessions as
`OPENWOP_TEST_BOUND_APPROVER_HEADERS` and `OPENWOP_TEST_SECOND_PRINCIPAL_HEADERS`
(read from suite 2.51.2), and mints that same person's `owk_` key as
`OPENWOP_TEST_BOUND_CREATOR_API_KEY`, with which suite 2.51.3 creates and reads
every trust-approver run; without it, those legs record `blocked`.
`aiProviders.toolAdmission` stays **unadvertised** until trust-approver passes
on a suite that reads the key (not yet measured).

**Local results, phase 2c** (suite **2.51.3**, advert flipped on for the
measurement only, one leg per run, 2026-12-22). The harness now supplies
`OPENWOP_TEST_BOUND_CREATOR_API_KEY` (a person's `owk_` key) and, because this
boot is bearer-only, `OPENWOP_TEST_SECOND_PRINCIPAL_API_KEY` (another person's
key) instead of session headers.

| Scenario / leg | Result |
|---|---|
| admission-order · truncated | pass |
| admission-order · inline-text | pass |
| admission-order · args-first | pass |
| admission-order · unknown-name | pass |
| admission-order · refusal | pass |
| trust-approver · held after an untrusted read | pass |
| trust-approver · another principal of the same tenant | pass |
| trust-approver · interrupt token (emailed link) | pass |
| trust-approver · the bound person releases the write | **blocked**: expected the run creator to release the write in a signed-in session; observed `403` to the creator's API key, and no session to present |
| tool-clarification · ask after the earlier call returns | pass |
| tool-clarification · bounded by `limits.clarificationRounds` | inapplicable |
| tool-turn-replay | inapplicable (`toolHooks.turnReplay` not advertised) |
| tool-turn-recovery · both legs | inapplicable (no `crashAfterDispatch` seam) |
| provider-tool-suppressed | inapplicable (no `providerExecuted` seam) |

**Why the bound-person leg is blocked here.** This host lets only the run's
creator decide the hold, and only in a signed-in session (ADR 1009 P2b rule 4).
The suite then needs `OPENWOP_TEST_BOUND_APPROVER_HEADERS`, a session of that
person. The conformance boot sets `OPENWOP_AUTH_DISABLE_COOKIES=true` (so a
request with no credential is a `401`, `auth.md` §3), and with that set the
host does not read a session cookie at all. A session needs either cookies on in
this boot or an OIDC bearer from an issuer the host trusts. The suite's OIDC
issuer is its own synthetic harness, so the host cannot mint one. Until one of
those changes, `aiProviders.toolAdmission` stays **unadvertised**.

> **CORRECTED 2026-12-22 (#7269 review): "the host cannot mint one" was the
> wrong obstacle, and auth was not the only one.** MEASURED locally, one leg per
> run, with the harness standing up its own issuer at the suite's issuer URL and
> presenting the bound person as an OIDC bearer (an OIDC bearer is a session lane
> here, `auth.kind 'subject'`): all four trust-approver legs and all five
> admission-order legs passed. Two things were needed besides the bearer:
> - **Tenant.** The creator's `owk_` key must live in `default`, issued by the
>   canonical user the host derives from the OIDC subject, with that user a
>   member of `default` and a host-signed `x-openwop-workspace-selection` header
>   beside the bearer. In the person's own tenant, the token leg's
>   `readInterruptToken` seam answered 404 (the suite reads it with its own key).
> - **Two fixture bugs** (#7269, `c30f04b087`), without which the bound leg fails
>   on ANY approval path:
>   - the approved `conformance_write` went through `ctx.http.safeFetch`, which
>     refuses loopback, so it threw `destination blocked: 127.0.0.1` and never
>     arrived. It now takes `assertEffectAllowed('network-egress')` and
>     `guardedEgressFetch`;
>   - the node re-executes on resume and re-programmed the mock from the start,
>     so the run read, wrote and held again instead of completing. The script now
>     loads once per run and node (`hasRunMockProgram`).
>
>   Each has a regression case in `test/adr1011-tool-admission-order.test.ts`,
>   sabotage-witnessed (`ctx.http.safeFetch` restored reds the write case;
>   `hasRunMockProgram` returning false reds the resume case).
>
> The harness cannot ship its own issuer: the host trusts one issuer URL with one
> key cache, and two suite scenarios serve their own issuer on that port
> (MEASURED: `v2-oidc-id-token-audience` went `blocked` after its 25 s port
> wait). Suite 2.51.4 mints the bound person's token itself
> (`OPENWOP_TEST_BOUND_OIDC_SUB`), which the next phase adopts.
>
> **What `guardedEgressFetch` reaches, precisely:** any public `https` address;
> a private or loopback address only as an exact origin listed in
> `OPENWOP_WEBHOOK_ALLOW_ORIGINS` (this lane lists the receiver's). The certify
> container sets `OPENWOP_WEBHOOK_ALLOW_PRIVATE=true`
> (`scripts/release-conformance.sh`), so there it reaches any private address
> and plain `http` too. It is not "only the listed origins".

> **CORRECTED 2026-12-22:** the phase 2b paragraph above says "the harness now
> mints two people of the suite's tenant and passes their sessions". It did not.
> That block sat behind `OPENWOP_AUTH_DISABLE_COOKIES !== 'true'`, which this
> boot sets, so it never ran (MEASURED: the 2.51.3 held leg first reported "the
> host refused, rather than held, the write of a run created with the suite's
> key", the no-key branch). Phase 2c moves the key minting out of that guard.

**Lane note.** One full `--filter "RFC 0256"` run sees `EADDRINUSE` on the
pinned receiver port from the second receiver-using leg on. The lane pins
`OPENWOP_WEBHOOK_RECEIVER_PORT`, and the scenario holds each leg's receiver
until `afterAll`. Each leg passes when run alone.

> **CORRECTED 2026-12-22 (phase 2d):** not seen on suite 2.51.4. One
> `--filter "RFC 0256|v2-oidc-id-token-audience|v2-lane-exp-only-bound"` run
> and the full lane both ran every trust-approver leg with zero `EADDRINUSE`
> (MEASURED, `OPENWOP_REQUIRE_BEHAVIOR=true`). Kept for the record; re-measure
> before citing either way.

**Phase 2d — `aiProviders.toolAdmission` ADVERTISED** (suite **2.51.4**,
2026-12-22). Suite 2.51.4 mints the bound person's ID token itself, on its own
harness issuer at `OPENWOP_TEST_OIDC_ISSUER_URL`, when
`OPENWOP_TEST_BOUND_OIDC_SUB` names the subject. The harness
(`conformance/run.ts`) runs no issuer. It:
- sets `OPENWOP_TEST_BOUND_OIDC_SUB`;
- resolves the canonical user the host derives from that subject and issues
  `OPENWOP_TEST_BOUND_CREATOR_API_KEY` in `default` with `createdBy` = that user;
- makes the person a member of `default` and puts a host-signed
  `x-openwop-workspace-selection` for `default` in
  `OPENWOP_TEST_BOUND_APPROVER_HEADERS` (the suite merges its `Authorization`
  over it).

The oidc lane's `issuers[]` is `[OPENWOP_OIDC_ISSUER]`, which this boot sets to
`OPENWOP_TEST_OIDC_ISSUER_URL`, so the suite's harness claim holds. On an
unknown `kid` the host's verifier re-fetches the issuer's JWKS with no cooldown
(`middleware/oidcVerifier.ts` `resolveKey`), which the three OIDC files need.

One leg per run, `toolAdmissionAdvertised()` returning true:

| Scenario / leg | Result |
|---|---|
| trust-approver · held after an untrusted read | pass |
| trust-approver · another principal of the same tenant | pass |
| trust-approver · interrupt token (emailed link) | pass |
| trust-approver · the bound person releases the write | pass |
| admission-order · truncated, inline-text, args-first, unknown-name, refusal | pass (5/5) |
| tool-clarification · ask after the earlier call returns | pass |
| tool-clarification · bounded by `limits.clarificationRounds` | inapplicable (`limits.clarificationRounds` is 5; the leg drives at most 4) |
| `v2-oidc-id-token-audience` | pass |
| `v2-lane-exp-only-bound` | pass (all four tests) |
| bound leg + both OIDC files, one run | pass (all three issuers shared the port) |

With `OPENWOP_REQUIRE_BEHAVIOR=true`: the RFC 0256 + OIDC subset records
`executed-pass` for `0256.admission-order`, `0256.trust-approver` and
`0256.clarification`, and for both OIDC scenarios. `0256.turn-replay`,
`0256.turn-recovery` and `0256.provider-tool-suppressed` stay `inapplicable`
(not advertised). The full lane passes 246/246 files (822 executed-pass,
390 inapplicable, 35 skipped).

So `toolAdmissionAdvertised()` returns `untrustedWriteHoldEnabled()`. The
operator's kill switch (`OPENWOP_UNTRUSTED_WRITE_HOLD=off`) lets a held write
run, so the advert and the `conformance-tool-turn` fixture are withdrawn with it.

**Egress, precisely.** The fixture's `conformance_write` goes through
`guardedEgressFetch`. That reaches any public `https` address, and a private
or loopback address only as an exact origin in `OPENWOP_WEBHOOK_ALLOW_ORIGINS`
(this lane lists the receiver's). The certify container sets
`OPENWOP_WEBHOOK_ALLOW_PRIVATE=true` (`scripts/release-conformance.sh`), so
there it reaches any private address and plain `http` as well.

**Phase 2e — the provider-executed seam is declared** (suite 2.51.4,
2026-12-22). RFC 0256 §F asks a host to list every tool the AI provider runs
inside its own call in the effect-seam manifest. Here those are the web search
and grounding a request hands to Anthropic, OpenAI or Google with `webSearch`
(ADR 1012), and the conformance mock's `provider-tool` round. Both sit under the
existing `provider.native-web-search` row, which now carries
`providerExecuted: true` (`host/effectSeamManifest.ts`).

MEASURED before the change: a `mode: replay` fork of a `provider-tool` turn
FAILED. The fixture's mock rounds were never recorded, so the fork dispatched
the round again and the guard refused its egress, which ended the node. The
suppression held (no second arrival) but the fork did not complete, which
`v2-provider-tool-suppressed` requires. A mock round whose program is RUN-scoped
(ADR 0967, which only the conformance fixtures use) now takes the replay lane a
real provider's round takes: recorded live, served on the fork. A node-keyed
mock program stays unrecorded, because those are RFC 0041 §B divergence
injections that must reach the mock.

| Scenario / leg | Result |
|---|---|
| `v2-provider-tool-suppressed` | pass (1 arrival, 0 on the fork, the fork completes) |
| `v2-effect-seam-manifest` | pass (both tests) |
| `v2-effect-seam-no-refire` | pass |

Found while building this phase: the effect-seam drift test
(`test/effect-seam-manifest.test.ts`) was red from phase 2c on, because the
fixture's guarded write had no `SEAM_CALL_SITES` entry. The fix (the call site
classified under `webhook.delivery`, the guarded egress dispatcher it posts
through) landed on #7269 itself, so this phase does not carry it.

**Phase 2f — the replay half of `toolHooks.turnReplay`, built and NOT
advertised** (suite 2.51.4, 2026-12-22). What RFC 0256 §D asks of a replay is
built (`host/replayToolResults.ts`):
- tool results are recorded before the next model round, and served on a
  `mode: replay` fork without running the tool (ADR 1002 D4, unchanged);
- the fixture's model rounds are recorded and served too (phase 2e);
- a record that fails to write now FAILS THE NODE
  (`tool_result_record_failed`) unless the tool's `replayPolicy` is
  `deterministic`. A tool with no declared policy counts as non-deterministic
  (RFC 0256 G3). Before, a lost record was logged and the turn went on. This
  applies to every agent run, not only the fixture;
- a result over the 1 MB record cap is recorded as its sha256 and size with a
  truncation marker, and is a miss on a replay. Before, nothing was recorded.

The facet's description also covers same-attempt RECOVERY (ADR 1011 P2), which
is not built, and this lane serves the seams profile, so the advert would run
`v2-tool-turn-recovery` too. MEASURED with `turnReplayAdvertised()` flipped
locally, one leg per run:

| Scenario / leg | Result |
|---|---|
| `v2-tool-turn-replay` | pass |
| tool-turn-recovery · non-deterministic write in doubt | FAIL (`status completed, no code`: `crashAfterDispatch` is ignored) |
| tool-turn-recovery · deterministic call in doubt re-runs | pass, vacuously: no crash happens, so the turn completes with one write |
| `v2-provider-tool-suppressed` | pass |

So `toolHooks` stays unadvertised (`host/toolAdmission.ts`
`turnReplayAdvertised()` returns false; `routes/discovery.ts` emits the family
with `turnReplay` only when it is true, and never `prePostEvents` or
`perToolAuthorization`). The advert waits for ADR 1011 P2.

> **CORRECTED 2026-12-22 (phase 2g):** the advert no longer waits. ADR 1011 P2 is
> built and both recovery legs pass for real; see phase 2g below.

**Phase 2g — same-attempt recovery, and `toolHooks.turnReplay` ADVERTISED**
(suite 2.51.5, 2026-12-22). ADR 1011 P2 is built, per the user's decisions:
- Recovery applies ONLY to a lease reclaim. The orphan lane passes
  `reclaimRecovery`; the executor reads the run's log before it starts a node,
  and a node whose last `node.started` has no terminal event and no open
  interrupt, at the attempt this execution would use, re-enters with
  `RunEffectContext.recovery`. A HITL, pause or approval resume, a retry and a
  loop revisit are unchanged (live).
- On recovery, this run's own recorded model rounds (`viaReplayLane`) and tool
  results (the replay guard) are served, at the same attempt and ordinal. A
  served call runs nothing; the loop emits the one `agent.toolCalled` the log
  carries, because the cut-off execution's buffered agent events were never
  written. The first call with no usable record is the one call in doubt: it
  re-runs when its `replayPolicy` is `deterministic` or `idempotent`, and
  otherwise the node fails `tool_outcome_unknown`, non-retryable.
- The genuinely read-only builtins are labelled `deterministic`:
  `openwop:schema.lookup`, `openwop:knowledge.search`, the knowledge retrievers
  and the pure compute-node tools. Web research and HTTP fetch (reads that
  leave the host), every write, and every MCP tool stay unlabelled, which is
  non-deterministic.
- Every decision is logged as `turn_recovery_decision`, with `decision`
  (`served`, `re-ran`, `tool_outcome_unknown`, `live`), a fixed `reasonCode`
  (`turn_recovery_*`) and `replayPolicy`; the re-entry itself as
  `turn_recovery_reentry`.
- `OPENWOP_TURN_RECOVERY=off` is the kill switch; it also withdraws the advert.

The crash is the fixture's `crashAfterDispatch` seam, simulated in process
under the seams profile. openwop ruled (2026-12-22; fixture text in 2.51.6)
that this satisfies the contract on three conditions. How each is met:

| Condition | How | Witness |
|---|---|---|
| 1. Nothing carries over | The cut-off `execute` dies with its loop, transcript and closures; the recovering execution loads a FRESH mock program, which the served rounds move on (`advanceRunMockProgram`). It reads only the invocation log. | Sabotage: keeping the cut-off mock program reds the rerun leg |
| 2. It stops dead | The seam marks the lease lost and throws `LeaseLostError` after the dispatch and before the record: the guard records no control-flow throw, the loop rethrows, the executor abandons with no terminal event (`node_stopped_lease_lost`, `run_abandoned_lease_lost`). | `test/adr1002-…` asserts no record for the call in doubt; sabotage: recording the `LeaseLostError` reds that case and the in-doubt leg |
| 3. The ordinary reclaim path | The seam leaves the lease expired. The orphan lane (`sweepOrphanedRuns` → `executeRun`, `reclaimRecovery`) reclaims the run after its grace window. Nothing re-dispatches it from the seam. | Sabotage: the orphan lane without `reclaimRecovery` reds the in-doubt leg |

The in-process lane did not run the orphan lane at all: `createApp` starts no
run-dispatch daemon, only `main()` does. `conformance/run.ts` now drives
`sweepOrphanedRuns` at the daemon's cadence (30 s), as it already drives the
webhook drain. The certify container runs the real `main()`.

MEASURED with `turnReplayAdvertised()` true, one leg per run:

| Scenario / leg | Result |
|---|---|
| `v2-tool-turn-replay` | executed-pass |
| tool-turn-recovery · non-deterministic write in doubt | executed-pass (crash after the write at 23:35:24; reclaimed 23:37:36; round 0 served, read served, round 1 served, write `tool_outcome_unknown`; 134 s) |
| tool-turn-recovery · deterministic call in doubt re-runs | executed-pass (crash after the read; reclaimed; round 0 served, read `re-ran`, write and the final round live; 145 s) |
| `v2-provider-tool-suppressed` | executed-pass |
| `v2-tool-clarification` · ask | executed-pass |
| `v2-tool-clarification` · rounds bound (2.51.5 drives limits up to 8; ours is 5) | executed-pass |

Before the orphan lane was driven, both recovery legs went `blocked` ("the run
did not settle within 240000 ms") after a real crash and abandonment, which is
how the missing daemon was found.

So `toolHooks.turnReplay` is advertised (`turnReplayAdvertised()` =
`turnRecoveryEnabled()`), pinned in both states by
`test/conformance-fixture-advert-gating.test.ts`.

> **CORRECTED 2026-12-22 (review of #7362; suite 2.51.6):** two changes after
> the review.
> - **A node outliving its abandoned execution stays fenced.** The orphan lane
>   cleared this process's lost-lease mark once no `executeRun` of the run was in
>   flight, but the abandon path does not wait for in-flight node tasks, so a slow
>   node could have its only fence removed and write beside the recovering
>   execution. Each node task now counts until it settles, and the decision is
>   `releaseLostLeaseForReclaim` (`none`, `cleared`, `deferred`). Witness: the
>   case in `test/adr0585-p0-lease-heartbeat-behavioural.test.ts`, red when a
>   node task stops counting and when the release stops deferring.
> - **Pinned to 2.51.6.** It changes text only: the fixture's
>   `crashAfterDispatch` description and `fixtures.md` now say when an
>   in-process simulation is allowed. All six legs above re-ran on 2.51.6, one
>   per run, and are executed-pass. The write-in-doubt leg crashed after the
>   write at 02:29:02Z and was reclaimed at 02:31:15Z: round 0, the read and
>   round 1 were served, and the write was `tool_outcome_unknown` (133 s). The
>   read-re-runs leg crashed after the read at 02:31:38Z and was reclaimed at
>   02:34:06Z: round 0 was served and the read re-ran (149 s).
>   The full lane with `OPENWOP_REQUIRE_BEHAVIOR=true` on 2.51.6 passed: 246/246
>   files and 986/986 tests, exit 0. Ledger: 830 executed-pass, 382 inapplicable,
>   35 skipped, 0 blocked, and every RFC 0256 requirement executed-pass.
