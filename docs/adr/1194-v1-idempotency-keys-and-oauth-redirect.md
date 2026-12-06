# ADR 1194 — Move the persisted `/v1` idempotency namespaces and the OAuth redirect URI to v2

Status: Accepted (2026-11-29, by the maintainer: "proceed with your
recommendations", i.e. every answer in § "Review (2026-11-29)" below). Was
Proposed (2026-11-29). The PR that first added this file was planning only. This PR adds this file and changes
no code, test, configuration or production state. Every step below that touches
production is a separate gate the maintainer approves. He changes every provider
registration himself. Host-only: no wire change, no RFC.

Decided by the maintainer on 2026-11-24: openwop-app's persisted idempotency
keys and its OAuth redirect URI move off `/v1`, and old event logs keep being
translated on read. On 2026-11-29 he asked for the move to be planned as an
ADR. This ADR reopens two `KEEP` recommendations of ADR 0812 (§ "Persisted and
third-party data", and the P3d design note). It does not overturn that ADR's
reasoning. That reasoning is the reason the plan below has a dual-read window
and is not a rename.

## Context

Measured on `origin/main` at `57bc2e5a45` (2026-11-29). File paths are under
`backend/typescript/src/` unless they start with another top-level directory.

### The ratchet today

`scripts/check-v1-reliance.mjs` skips any line that carries `ADR 0812 KEEP` and
counts it in `keptV1Lines`. That count is a ratchet, baseline **9**
(`scripts/v1-reliance-baseline.json`). `keptLines`
(`scripts/v1RelianceScan.mjs:142-150`) counts only marked lines that contain the
string `/v1/`, so not every marked line is counted:

| Marked line | Counted | What it is |
|---|---|---|
| `host/idempotentResponse.ts:40` (union), `:45` (`RUNS_IDEMPOTENT_ENDPOINT`), `:49` (`IDEMPOTENT_ENDPOINTS`), `:64`, `:65` (`REQUEST_VERSION`) | 5 | idempotency namespace |
| `routes/runs.ts:122` (`RUNS_ENDPOINT`) | 1 | idempotency namespace |
| `routes/userAgents.ts:75` (`AGENTS_ENDPOINT`) | 1 | idempotency namespace |
| `features/email/engagementService.ts:6` (doc comment), `:354` | 2 | `/v1` links in email already sent |
| `features/connections/oauthFlow.ts:223` | 0 (spells `'/v1'`, no trailing slash) | OAuth redirect URI |
| `middleware/a2aInterfaceErrors.ts:95` | 0 (spells `` `/v1${VENDOR_ROOT}` ``) | A2A inbound path |

So 7 of the 9 are the idempotency namespaces and 2 are the email recogniser.
The OAuth and A2A lines are marked, but the ratchet cannot see them.

### Item 1: the idempotency namespaces

**What is persisted.** One table, `idempotent_response`. It was created by
Postgres migration 35 (`storage/postgres/schema.ts:814`, DDL at `:832-849`) and
SQLite migration 37 (`storage/sqlite/schema.ts:849`, DDL at `:871-888`). The
primary key is `(tenant_id, endpoint_id, idempotency_key)`. The columns are
`request_digest`, `state` (`pending|completed|released`), `claim_token`,
`claim_expires_at`, `response_status`, `response_body`, `run_id`,
`created_at` and `updated_at`. **The request body is not stored.**

**Stores.** Postgres (`storage/postgres/index.ts`): the claim is at `:1471-1567`
and is **not one transaction**. It runs `INSERT … ON CONFLICT DO NOTHING`, then
a `SELECT`, then a CAS `UPDATE` for reclaim. Complete is at `:1569`, release at
`:1585` and prune at `:1593-1598`. The run create also commits the ledger row
inside its own transaction (`COMPLETE_IDEMPOTENT_RESPONSE_SQL`, `:517-551`).
SQLite (`storage/sqlite/index.ts`): the claim is one `db.transaction` (`:1069`,
called at `:1937`). `memory://` is the SQLite adapter on `:memory:`
(`storage/index.ts:121-124`). There is **no Firestore adapter** for this table.
The only adapters are SQLite, memory (SQLite) and Postgres (`storage/index.ts:132`).
`host/appMigrations.ts` holds no idempotency entry.

**Key format.** `endpoint_id` is one of six literals in the closed union
`IdempotentEndpoint` (`host/idempotentResponse.ts:40`). Two of them spell
`/v1`: `'POST:/v1/runs'` and `'POST:/v1/host/openwop-app/agents'`. The other
four are already unversioned. `idempotency_key` is the caller's header. The
in-app eval lane writes `eval-once:<dedupeKey>` into the same `POST:/v1/runs`
namespace (`host/evals/createEvalRun.ts:374`, `:394-399`).

**The digest binds the namespace string.** `canonicalRequestDigest` hashes the
prefix `` `${endpoint} ${REQUEST_VERSION[endpoint]}` `` before the sorted body
(`host/idempotentResponse.ts:99-123`). A renamed namespace therefore changes the
digest of an identical body. Because the body is not stored, **an existing
row's digest cannot be recomputed under a new name**. ADR 0812's P3d note
(step 2, "recomputing `request_digest` in both stores") cannot be done from
stored data.

**Who reads the namespace.**
- `routes/runs.ts:409-471`: claim, replay (the stored URLs are re-minted from
  `runId`, `remintRunWireUrls`, `:471`), and release (`:981`).
- `routes/userAgents.ts:115-239`: claim, complete and release.
- `host/evals/createEvalRun.ts:394-409`: claim, replay and release.
- `observability/metricSeams.ts:304`: the `endpoint` label of
  `openwop.idempotency.claim` (`observability/metrics.ts:219-227`). The SLOs on
  it key on `outcome` only (`docs/SLO.md:234-236`). No in-repo dashboard or
  alert keys on `endpoint`.
- Seven test files spell the literal (`idempotency-tenant-isolation`,
  `idempotency-migration-and-logs`, `idempotent-run-admission`,
  `storage-adapter-parity-testcontainers`, `metrics-golden-telemetry`,
  `metrics-seam-coverage`, `check-v1-reliance`).

**TTL and retention, measured from code.**
- `OPENWOP_IDEMPOTENCY_TTL_DAYS` defaults to **7** days. `0` disables it
  (`host/retentionSweepDaemon.ts:54-62`).
- The sweep runs **hourly** (`:42`). It deletes `created_at < now − TTL`
  (`:543-564`, then `pruneIdempotentResponses`). Because the TTL defaults on,
  the daemon starts on every default host (`index.ts:1010-1016`).
- **The claim path never checks age** (`postgres/index.ts:1488-1491`). A row
  can be replayed until the sweep deletes it. The real window is therefore TTL
  plus up to one sweep interval, longer if a sweep tick fails (it logs
  `idempotent response ttl tick error` and continues). On an install with
  `OPENWOP_IDEMPOTENCY_TTL_DAYS=0`, rows are kept forever.
- The lease on a pending claim is the request timeout + 60 s, or 360 s when the
  timeout is disabled (`idempotencyLeaseMs`, `host/idempotentResponse.ts:170-176`).
- ADR 0812 last measured the table on production on 2026-10-17: it held 74
  `POST:/v1/runs` rows. This ADR made no production read.

**Normative rules that bind the move** (`../openwop/spec/v2/core`, read at
`7e14a327d`):
- `idempotency.md:8`: "A retried request MUST NOT create a second run."
- `idempotency.md:17`: a record is keyed by `(authenticatedTenantId,
  canonicalEndpointId, callerIdempotencyKey)`. The spec does not fix the
  spelling of `canonicalEndpointId`, so the rename is the host's choice.
- `idempotency.md:18`: a record MUST be retained for at least 24 hours.
- `idempotency.md:31`: "Of two concurrent same-key requests a host MUST process
  exactly one to completion and MUST NOT process both."
- `conformance.md:152` (production profile): the host MUST tolerate at least
  five retries of one key within its retention.

Together these rules forbid a rename that drops readable records before their
retention ends. They also forbid one that lets two instances of different
releases each claim the same key. Both are possible during a Cloud Run rolling
deploy.

### Item 2: the OAuth redirect URI

**The emitter.** `redirectUri()` (`features/connections/oauthFlow.ts:210-224`)
returns `${callbackBaseUrl}/v1/host/openwop-app/connections/<provider>/callback`,
unless `OPENWOP_OAUTH_REDIRECT_UNVERSIONED=true` is set. With the flag it drops
the `/v1`. The callback ROUTE is already unversioned. A provider's GET to the
`/v1` spelling reaches it through the ADR 0806 bodiless `308` forward:
`isOAuthCallbackTwin` (`oauthFlow.ts:204-208`) is wired into
`heldByThirdParties` (`index.ts:705-711`). Each forward logs
`retired_twin_forward` with its family (`middleware/protocolVersion.ts:807`).

**In-flight flows survive a flip.** The pending-auth row stores the
`redirect_uri` that the authorize request sent (`oauthFlow.ts:53-57`). The token
exchange replays it (`:470`). Pending rows expire after **10 minutes**
(`PENDING_TTL_MS`, `:63`). The refresh daemon sends no `redirect_uri`
(`features/connections/refreshDaemon.ts`), so existing connections are not
affected by any change to the redirect URI.

**Other emitters, out of scope.** GitHub Copilot BYOK OAuth is already
unversioned (`byok/copilotOAuth.ts:55`, `:79`). Firebase Auth sign-in uses
`/__/auth/handler` (`DEPLOY.md:1342-1355`). The SAML ACS URL comes from
`OPENWOP_SAML_ACS_URL`. Inbound-ingest URLs are already unversioned
(`oauthFlow.ts:175-177`).

**The admin panel.** Since #6282 (`b476d1cf0`) the panel shows the URI that the
server sends (`features/connections/routes.ts:305-320`). It shows that URI only,
never the next one.

**Which providers register a redirect URI.** Every `authFlow: 'pkce'` provider
goes through the same `redirectUri()`. Built-ins
(`features/connections/providerRegistry.ts`) are `google` (`:148`), `slack`
(`:189`), `zoom-webinar` (`:243`), `bigquery` (`:475`), `bigquery-write`
(`:505`), `microsoft-graph` (`:609`), `gmail` (`:654`), `workday` (`:693`),
`dropbox` (`:713`) and `box` (`:730`). Operator-installed connection packs
(`examples/connection-packs/*/pack.json`, `authFlow: "pkce"`) are `github`,
`google-ads`, `google-merchant`, `google-workspace`, `hubspot`, `jira`,
`microsoft365`, `netsuite`, `notion`, `salesforce`, `workday` and `zendesk`.
`github-publish`, `github-read`, `zoom` and the messaging channels are bearer
or API-key connections with no redirect.

**What is known about this deployment.** Production's Gmail client holds the
`/v1` URI (ADR 0806, correction at `:244`). Which other providers have a client
configured, and which URIs their consoles hold, is not in the repo. Only a
production read (the admin panel) can answer it.

> **MEASURED on production, 2026-11-29 (read-only).** Two reads, no writes:
> `gcloud run services describe openwop-app-backend` (env var NAMES only) and
> one superadmin `GET /host/openwop-app/connections-oauth-clients` from the
> maintainer's signed-in browser (client ids and secrets were not read out).
> - **Configured provider clients: `google` and `gmail`, nothing else real.**
>   Both live in the Google Cloud console, which accepts several redirect URIs,
>   so O1 is "add one URI per id, twice" and no single-URI swap is needed on
>   this deployment.
> - The other **17 configured clients are conformance residue** (`conf-asmd-*`,
>   `conf-noiss-*`, `conf-nopkce-*`, `conf-pin-*`, `conf-plain-*`, `conf-prm-*`,
>   `conf-res-*`, `synthetic`, `synthetic-noiss`, `synthetic-noiss-b`): test
>   clients written into production settings. Out of scope here; a cleanup
>   finding for its own PR.
> - The endpoint builds **48** redirect URIs, every one `…/api/v1/host/openwop-app/connections/<id>/callback`.
> - No `OPENWOP_OAUTH_<PROVIDER>_*` env vars are set (only the Copilot BYOK pair,
>   already unversioned and out of scope), and `OPENWOP_IDEMPOTENCY_TTL_DAYS` is
>   unset, so the 7-day default applies.
> - The `idempotent_response` row count was NOT read: it needs a database
>   credential. It is not needed for correctness (Q10).

**Adopters.** README (`:399-405`, `:424-432`) and DEPLOY.md (`:1589-1596`)
already tell operators to register **both** URIs. White-label adopters (CasaVoga,
BookAI, KickTodo, MyndHyve, DeckTalk) run their own hosts, provider consoles,
TTL settings and upgrade cadence. A guessed URI already failed once on
casavoga-prod (`routes.ts:312-313`).

**Normative rules.** `oauth.md:38`: "use one fixed, registered redirect URI per
provider". `oauth.md:37` requires a redirect URI per provider that no other
provider shares, where `iss` is not validated (RFC 9700 §4.4.2). Both spellings
stay per-provider. `versioning.md:184-185`: the `/v1/host/<org>` twin retires
with `/v1`, and after retirement a host MAY answer a GET there with a bodiless
`308`. RFC 9700 §4.1.3 requires exact string matching of the redirect URI at the
provider. That is why the host cannot move ahead of the provider console.

### The other KEEP lines: not in scope

- **Email engagement** (`engagementService.ts:6`, `:354`). Line 354 runs at
  SEND time. It stops a body rendered before ADR 0656, which already holds a
  `/v1` tracked link, from being wrapped a second time. Inbound clicks on `/v1`
  links in email already sent are answered by the ADR 0806 forward, not by this
  line. **Those links never age out.** `unsubscribe` and `preferences` tokens
  are deliberately never purged (`engagementService.ts:176-179`), because they
  back the CAN-SPAM/GDPR opt-out. An unsubscribe link in a 2026-09 email must
  keep working indefinitely, so the recogniser and the forward stay. One fix is
  in scope as a side effect: the line-6 doc comment says clicks are rewritten
  to `<base>/v1/…`, which is false today (`:357` writes `vendorPublicBase`). It
  is corrected in I1.
- **A2A** (`a2aInterfaceErrors.ts:95`). This line runs before the negotiator, so
  that an A2A client still configured with the `/v1` URL gets its `410` as a
  JSON-RPC error. It is held by third parties' agent configurations, and the
  ratchet does not count it. It stays until the `/v1` front itself is removed
  (ADR 0806 "after the cut", V2 completion plan W9). That is not this ADR.

## Decision

### D1 — Idempotency: a dual-read window, then a removal gated on a drain

The namespaces are renamed to `'POST:/runs'` and
`'POST:/host/openwop-app/agents'`. Old rows are never rewritten. They are read
in place until they age out, and the reader is deleted only after a recorded
drain. Three releases, each a gate:

1. **I1, dual-read with the old write (rolling-safe both ways).** The code
   speaks canonical ids. One map in `host/idempotentResponse.ts`,
   `LEGACY_LEDGER_NAMESPACE`, with one `ADR 0812 KEEP` line per endpoint, names
   the old strings. The claim **still writes the legacy namespace** and also
   looks up the canonical one. A pre-I1 instance and an I1 instance write the
   same primary key, so the existing `ON CONFLICT` keeps them exclusive. The
   `Storage` claim takes an optional `legacy: { endpoint, requestDigest }`. It
   returns the namespace the row lives in (`claimedAs`), so `complete`,
   `release` and the run-create in-transaction commit (`postgres/index.ts:517-551`)
   write to that row. Every caller (runs, agents, eval) goes through one helper.
   No caller passes namespaces by hand.
2. **I2, write canonical and keep reading legacy.** New claims write the
   canonical namespace. A legacy row found for the same `(tenant, key)` is
   honoured as if it were canonical. A completed row is replayed, a digest that
   differs from `canonicalRequestDigest(body, legacyNs)` (computable, because
   the body is in hand) is a 409 mismatch, a live pending row is in flight, and
   an expired pending row is reclaimed in place.
   **Postgres atomicity:** the claim becomes one transaction that first takes
   `pg_advisory_xact_lock` on a hash of `(tenant_id, idempotency_key)`. I1
   already takes the same lock, so an I1 instance and an I2 instance cannot both
   find "no row" and insert under different namespaces. SQLite is already one
   transaction. **I1 is a `requiredStop`** in `releases.json` (ADR 0052 §D2).
   A pre-I1 binary takes no lock and does not read the canonical namespace, so
   it must not run beside I2.
   I2 also registers an ADR 1164 backfill, `idem-legacy-namespace-drain`. Its
   `remaining` is the count of legacy-namespace rows. Its batch deletes legacy
   rows with `created_at < now − W`, where `W` is the TTL, or 7 days when the
   TTL is `0` (open question Q3). That is the predicate the TTL sweep already
   applies, so it adds no new deletion class.
3. **I3, delete the reader.** The map, the legacy lookup and the lock are
   removed. I3 calls `assertBackfillsDone(['idem-legacy-namespace-drain'])`
   (ADR 1164 D2) and carries `requiresBackfills` in `releases.json`. I2 is a
   `requiredStop`. An install, including an adopter's, therefore cannot reach
   I3 while a legacy row is still inside its retention.

### D2 — OAuth: show both URIs, flip by configuration, then flip the default, then drop the forward

1. **O0 (code).** The admin panel and `GET …/connections-oauth-clients` also
   return `nextRedirectUris`, the unversioned URI, while the flag is off. The
   operator can then copy both URIs from the server instead of guessing (the
   #6282 lesson). README and DEPLOY.md gain the per-provider checklist below.
2. **O1 (the maintainer, at the provider consoles).** He registers the
   unversioned URI beside the `/v1` one at every configured provider.
3. **O2 (a production configuration write).** Set
   `OPENWOP_OAUTH_REDIRECT_UNVERSIONED=true` on this host. That switch already
   exists and is tested (`oauth-clients-redirect-uris`,
   `adr0806-third-party-addresses-survive-cut`).
4. **O3 (code release).** Unversioned becomes the default. The flag is retired.
   The release carries an `operatorActions` entry (ADR 1164 D4): "register
   `…/api/host/openwop-app/connections/<provider>/callback` at every provider
   before upgrading". Whether to keep a one-release opt-back is Q6.
5. **O4 (the maintainer, at the provider consoles).** He removes the `/v1` URIs.
   He does this at least 10 minutes (`PENDING_TTL_MS`) after O2, and only once
   the callback forwards have stopped.
6. **O5 (code).** Remove `isOAuthCallbackTwin` from `heldByThirdParties`
   (`index.ts:710`), together with the function and the `KEEP` marker at
   `oauthFlow.ts:223`. The precondition is zero `retired_twin_forward` lines for
   the `host/openwop-app/connections` family over the window in Q7. The forward
   for the other public vendor addresses (email links) stays.

### Alternatives weighed

| | A. Leave forever (status quo) | A2. Centralise as opaque constants | B. One-shot data migration | **C. Dual-read window, then cut (chosen)** | D. Flip with no window |
|---|---|---|---|---|---|
| What | 7 KEEP lines stay | One map of opaque storage ids; the code says `POST:/runs`, the database keeps `/v1` | Rewrite `endpoint_id` (and the digest) in a schema migration | I1 → I2 → I3 above | Rename in one release |
| Production data written | none | none | every row | none, beyond the TTL-equivalent drain | none |
| Correctness | safe | safe | **Infeasible as specified**: the digest cannot be recomputed without the body. It needs a new `digest_ns` column or a permanent legacy digest prefix, and a non-atomic rename during a rolling deploy double-executes a retry | Safe if I1 is a required stop and the lock holds | A retry that spans the deploy executes twice (`idempotency.md:8`), for up to 7 days of keys |
| `/v1` in the database | forever | forever | gone at once | gone after the drain | gone at once |
| keptV1Lines | 9 | 4 | 2 | 9 → 3 → 3 → 1 | 2 |
| Cost | none | small | a migration, a new column, a required stop | three releases, a lock on the Postgres claim | one release |
| Against the decision | contradicts it | half-meets it (the code moves, the database does not) | meets it, but unsafely | meets it | meets it, but breaks the spec |

C is the only option that meets the 2026-11-24 decision and the normative
rules. A2 is the fallback if Q1 is answered "not worth three releases". It
costs one PR and no gate.

For OAuth, there are two alternatives. **Switch at the cut** was rejected by ADR
0806 (`:244`): Gmail would have broken. **Leave `/v1` forever** keeps the
forward, and with it a `/v1` code path on a v2-only host, permanently. That
contradicts the decision. The chosen path moves the host first by
configuration, so rollback is one env write. The default moves only after this
host has run on the unversioned URI.

## Phased plan and gates

The maintainer approves every row marked **Gate**. The release manager runs the
train. Nothing is deployed outside it (CLAUDE.md, ADR 1166).

| Phase | Kind | Who approves / acts | What is written | How to verify | Rollback |
|---|---|---|---|---|---|
| I1 | code PR + **Gate**: deploy | maintainer approves the deploy; release manager | code only; the ledger still writes legacy rows | `openwop.idempotency.claim` outcome mix unchanged (`docs/SLO.md:234-236`); a same-key `POST /runs` replay on this host still answers `OpenWOP-Idempotent-Replay: true` | redeploy the previous revision. Safe: I1 writes what pre-I1 writes |
| I2 | code PR + **Gate**: deploy | maintainer, after confirming no pre-I1 revision serves traffic (`gcloud run revisions list`, read-only) | new rows under `POST:/runs` and `POST:/host/openwop-app/agents`; the drain job deletes legacy rows older than `W` (pausable: `OPENWOP_BACKFILL_PAUSED=1`) | claim metric label shows the new endpoint values; a key first used before I2 replays after it; the drain report counts down | redeploy I1. Safe: I1 reads both namespaces. **Never roll back below I1** once I2 has written |
| I2→I3 | **Gate**: read-only check | maintainer | nothing | the drain reports done (Data Health or `scripts/doctor.mjs`), at least TTL + 1 h after I2 reached 100% | n/a |
| I3 | code PR + **Gate**: deploy | maintainer | code only; boot refuses if the drain is not done | boot log clean; replay of a key first used after I2 still works | redeploy I2 |
| O0 | code PR (no production effect beyond the deploy) | normal train | code and docs | the panel shows both URIs per provider | revert |
| O1 | **Gate**: provider consoles | **maintainer does it himself** | an added redirect URI per configured provider | each console lists both URIs; Google may take minutes to hours to propagate | remove the added URI |
| O2 | **Gate**: production config | maintainer approves `gcloud run services update openwop-app-backend --update-env-vars OPENWOP_OAUTH_REDIRECT_UNVERSIONED=true` (never `--set-env-vars`) | one env var | the panel shows the unversioned URI as current; connect each configured provider end to end; OAuth-callback `retired_twin_forward` lines stop within 10 min | `--remove-env-vars OPENWOP_OAUTH_REDIRECT_UNVERSIONED`. Safe while both URIs stay registered; in-flight flows replay their stored URI |
| O3 | code PR + **Gate**: deploy | maintainer | code; the release note's `operatorActions` | as O2, with the flag absent | redeploy the previous revision with the flag still set |
| O4 | **Gate**: provider consoles | **maintainer does it himself** | removes the `/v1` URI per provider | connect still works; zero OAuth-callback forwards | re-add the URI |
| O5 | code PR + **Gate**: deploy + a log read | maintainer approves the read of `retired_twin_forward` over the Q7 window, then the deploy | code only | a `/v1` callback GET now answers `410` | redeploy O4's revision |

The I track and the O track are independent. They can run in either order or
side by side.

## Operator and adopter checklist, per provider

For each provider id `<p>` with a client configured, register
`https://<host>/api/host/openwop-app/connections/<p>/callback` **beside** the
existing `https://<host>/api/v1/host/openwop-app/connections/<p>/callback`. Then
set the flag (or upgrade to O3). Wait at least 10 minutes and remove the `/v1`
URI. One Google client that serves several ids (`google`, `gmail`, `bigquery`,
`google-workspace`, …) needs both URIs **for each id** it serves.

The "several URIs" column is from provider documentation as this ADR
understands it. **Confirm it in each console.** Where a provider accepts only
one URI, overlap is impossible. The swap is then made immediately before O2,
and a flow started in the last 10 minutes fails once with `redirect_uri_mismatch`
(see Q5).

| Provider (ids) | Where | Several URIs? |
|---|---|---|
| Google (`google`, `gmail`, `bigquery`, `bigquery-write`, `google-workspace`, `google-ads`, `google-merchant`) | Cloud Console → Credentials → OAuth client → Authorized redirect URIs | yes |
| Microsoft (`microsoft-graph`, `microsoft365`) | Entra → App registrations → Authentication → Web → Redirect URIs | yes |
| Slack (`slack`) | api.slack.com/apps → OAuth & Permissions → Redirect URLs | yes |
| Zoom (`zoom-webinar`) | Marketplace app → OAuth → Redirect URL + OAuth allow list | allow list: yes; redirect URL: one |
| Dropbox (`dropbox`) | App console → Settings → Redirect URIs | yes |
| Box (`box`) | Developer console → Configuration → OAuth 2.0 Redirect URI | confirm |
| Workday (`workday`) | Register API Client → Redirection URI | likely one: swap |
| GitHub (`github` pack) | OAuth App → Authorization callback URL | one. GitHub accepts a `redirect_uri` below it, so a common parent works, but that widens the match: Q5 |
| HubSpot (`hubspot`) | App → Auth → Redirect URLs | yes |
| Atlassian (`jira`) | Developer console → Authorization → Callback URL | confirm |
| NetSuite (`netsuite`) | Integration record → Redirect URI | likely one: swap |
| Notion (`notion`) | Public integration → Redirect URIs | yes |
| Salesforce (`salesforce`) | Connected / External Client App → Callback URL (one per line) | yes |
| Zendesk (`zendesk`) | OAuth client → Redirect URLs | yes |

Adopters (CasaVoga, BookAI, KickTodo, MyndHyve, DeckTalk): the same checklist
applies against their own `OPENWOP_OAUTH_CALLBACK_BASE_URL`. The I track needs
no action from them beyond the required stops, which `scripts/upgrade-plan.mjs`
enforces. An adopter running with `OPENWOP_IDEMPOTENCY_TTL_DAYS=0` gets the
fixed `W` of Q3.

## The ratchet, per phase

| After | keptV1Lines | Why |
|---|---|---|
| today | 9 | 7 namespace + 2 email |
| I1 | **3** | 7 namespace lines → 2 (the legacy map); the email doc comment at `engagementService.ts:6` corrected (it no longer spells `/v1/`) |
| I2 | 3 | the map is still read |
| I3 | **1** | the map is deleted; only `engagementService.ts:354` remains, and it stays (see "not in scope") |
| O0–O5 | unchanged | the OAuth line spells `'/v1'` and was never counted. O5 deletes its marker; a test pins that `oauthFlow.ts` spells no `/v1` |

`ownV1PathRefs` and `backendVersionedOwnUrls` stay at their hard zero
throughout. `testCorpusV1Refs` (280) falls by whatever the moved idempotency
tests spelled. Each PR lowers the baseline in the same commit.

## Tests each phase adds

Each test is proven by sabotage: the stated mutation turns it red, per the
repo's sabotage-witness convention.

- **I1.** An adapter-parity case on SQLite and Postgres testcontainers: a key
  claimed under the legacy namespace by a "pre-I1" direct storage call is seen
  by an I1 claim as replay, mismatch or in-flight, according to the row's state.
  *Sabotage:* drop the legacy lookup, and the replay case creates a second run.
  A namespace-routing case: `complete` and `release` reach the row the claim
  returned. *Sabotage:* hard-code the canonical namespace in `complete`, and the
  run-create commit finds zero rows.
- **I2.** The cross-release race on Postgres: an I1-style claim and an I2-style
  claim on the same `(tenant, key)`, released together, end with exactly one
  `claimed` (`idempotency.md:31`). *Sabotage:* remove the advisory lock, and
  the race produces two rows under the repeat loop. Further cases: an eval
  `eval-once:` row written legacy replays through `createAgentEvalRunOnce`
  (*sabotage:* bypass the helper in `createEvalRun.ts`); the drain's `remaining`
  and batch, with a row younger than `W` that survives (*sabotage:* drop the age
  predicate); and the metric label carries the canonical value.
- **I3.** The boot refuses while the drain is unfinished (ADR 1164 case 8
  shape). A test asserts no `/v1` remains in `host/idempotentResponse.ts`. The
  ratchet test is held at 1.
- **O0.** The panel payload carries `nextRedirectUris` that equal the builder's
  output with the flag set (*sabotage:* build the URI in the route instead of
  calling `redirectUri()`).
- **O3.** `oauth-callback-base` and `oauth-clients-redirect-uris` flip to
  unversioned by default. The ADR 0806 mid-flow replay case is kept.
- **O5.** A `/v1` callback GET answers `410`. The public-vendor forward for
  email links still answers `308` (*sabotage:* delete the whole
  `heldByThirdParties` predicate, and the email case goes red).

## Risks

- **A retried POST during cutover executes twice.** This is the main risk of
  any rename. The I1 required stop, the shared advisory lock and the legacy read
  close it. What remains is a pre-I1 binary running beside I2, which the
  release manifest refuses and a rollback below I1 would reintroduce. Both are
  written into the gates.
- **A rollback below I1 after I2.** The rows written by I2 become invisible, and
  their retries re-execute. The rollback column forbids it. The release notes
  must say so.
- **The lock adds a transaction and a round trip to every Postgres claim**
  (`POST /runs`, agents, eval). It overlaps the transaction model of ADR 1185
  (row-level security), which wants every query inside a tenant-scoped
  transaction. The two should land compatibly, not one after the other.
- **The sweep fails silently.** Legacy rows outlive the TTL. The drain gate
  measures rows, not time, so I3 waits.
- **Provider propagation.** A Google change can take hours, and O2 before
  propagation gives `redirect_uri_mismatch`. O1's check is the console, and O2
  verifies with a real connect.
- **Single-URI providers** cannot overlap. See Q5.
- **An adopter upgrades to O3 without registering the new URI.** Connect breaks
  at that adopter until they do. Existing connections keep refreshing. Mitigated
  by `operatorActions` and Q6.
- **External dashboards keyed on the `endpoint` metric label** see a new series
  at I2. None exist in the repo.

## Open questions for the maintainer

1. **C or A2?** C meets the 2026-11-24 decision fully, in three gated releases.
   A2 (opaque constants in one map) takes one PR and no gate, but leaves `/v1`
   in the database.
2. **Postgres exclusion:** an advisory transaction lock (recommended), or the
   lock-free "insert, then check the other namespace, legacy wins a tie"
   protocol? The second avoids the transaction but is harder to prove.
3. **`W` when `OPENWOP_IDEMPOTENCY_TTL_DAYS=0`:** drain legacy rows older than 7
   days anyway (recommended; the spec floor is 24 h), or leave the reader in
   place on such installs until the operator sets a TTL?
4. **Which providers are configured on app.openwop.dev, and which URIs do their
   consoles hold?** Only Gmail is on record. This needs your read of the admin
   panel. I made no production read.
5. **Single-URI providers (GitHub OAuth App, and possibly Workday, NetSuite and
   Zoom's redirect URL):** swap at O2 and accept up to 10 minutes of failed
   connects, use a common-parent callback (GitHub; wider match), or move GitHub
   to a GitHub App (up to 10 callback URLs)?
6. **O3:** keep a one-release opt-back env for adopters who have not
   re-registered (one more KEEP, uncounted), or none?
7. **O5 window:** how many days of zero OAuth-callback forwards before the
   forward goes (30 recommended)?
8. **Widen `keptLines`** to count `/v1` not followed by `/`? That would surface
   the OAuth and A2A markers (9 → 11 today) so the ratchet sees every KEEP.
9. **Adopter notice:** release notes only, or also a direct note to the five
   named adopters before O3?
10. **Optional measurement:** may a read-only count of `idempotent_response` by
    `endpoint_id` be run on production before I1, to size the window? It is not
    needed for correctness.

## Review (2026-11-29) — recommended answers (ACCEPTED 2026-11-29)

Reviewed by the planning session against the code and the two production reads
above. These are recommendations; the maintainer's acceptance flips the status.

1. **C, not A2.** A2 leaves `/v1` in the database, which is what the 2026-11-24
   decision rejected. C is three gated deploys, but each is small, the table is
   small (74 rows on 2026-10-17) and the window is the 7-day default, so the
   three releases can ride normal nightly deploys.
2. **The advisory transaction lock.** It is provable with the race test, and it
   lives only from I1 to I3. The lock-free protocol is harder to witness by
   sabotage. Land it compatibly with ADR 1185's tenant-scoped transaction.
3. **Drain after 7 days anyway** when the TTL is `0`: the spec floor is 24 h,
   and an install that never drains could never reach I3.
4. **Answered by measurement:** `google` and `gmail` (Google console). O1 here
   is two console edits per Google client, not fourteen providers.
5. **None on this deployment.** For adopters, document swap-at-O2 for
   single-URI providers. Do not use GitHub's common-parent match: it widens a
   redirect match that `oauth.md:38` and RFC 9700 §4.1.3 want exact.
6. **Keep a one-release opt-back** (`OPENWOP_OAUTH_REDIRECT_V1=true` for one
   release after O3). Adopters' consoles are unknown, and an opt-back is cheaper
   than a broken connect.
7. **30 days** of zero OAuth-callback forwards before O5.
8. **Yes, widen `keptLines`** to count `/v1` not followed by `/`, in I1. A
   ratchet that cannot see two of its own KEEP lines is under-counting.
9. **Release notes plus a release-bus note** to the five adopter sessions
   before O3. They read the bus, so this costs nothing.
10. **Optional; skip unless the window needs sizing.** If wanted, the
    maintainer runs (read-only):
    `SELECT endpoint_id, count(*), min(created_at), max(created_at) FROM idempotent_response GROUP BY 1;`
