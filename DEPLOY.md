# workflow-engine — GCP deployment bootstrap

> **This is the Google Cloud (GCP) deploy pack.** It is one of several — the app
> runs on any host. To pick a different target (vendor-neutral Docker Compose,
> Fly.io, Render/Railway, AWS, Azure) start at **[`deploy/README.md`](deploy/README.md)**.
> The GCP pack's orchestrator is **[`deploy/gcp/up.sh`](deploy/gcp/up.sh)**;
> `firebase.json` / `.firebaserc` / `Dockerfile` stay at the repo root by
> Firebase/Cloud-Build convention.

Reproducible recipe for the live demo at `app.openwop.dev`. Captures every
gcloud / firebase / DNS step that brought up the Phase 1 + Phase 2 stack
so future maintainers can rebuild it from scratch in <30 min.

Read alongside `DEPLOY-SMOKE.md` (the live-deploy verification sequence).

## White-label quick path

For a new branded fork, use the deploy helper instead of copying the
`app.openwop.dev` commands below verbatim. It keeps the backend -> frontend
order, grants Secret Manager access to the runtime service account, builds the
SPA with an SSE URL that bypasses the Firebase `/api` proxy, runs the branding
leak guard, deploys Firebase Hosting, and verifies `/api/readiness`.

The helper is a dry run unless explicitly confirmed:

```bash
OPENWOP_GCP_PROJECT=<your-project> \
OPENWOP_RUN_SERVICE=<your-cloud-run-service> \
OPENWOP_RUN_REGION=<region> \
OPENWOP_FIREBASE_TARGET=<hosting-target> \
OPENWOP_PUBLIC_BASE_URL=https://<your-domain> \
bash deploy/gcp/up.sh
```

The helper defaults `OPENWOP_DEPLOY_POSTURE=cookie-per-visitor`: every visitor
gets an isolated anonymous cookie tenant, and the managed free tier is usable
without sign-in under the existing rate limits. Set
`OPENWOP_DEPLOY_POSTURE=bearer-shared` for a shared demo token posture, or
`OPENWOP_DEPLOY_POSTURE=auth` to require sign-in for managed-tier turns.
`OPENWOP_MANAGED_ANON_SIGNIN_REQUIRED=true|false` can override only that
managed-tier sign-in wall.

After the printed commands look right, execute them:

```bash
OPENWOP_DEPLOY_CONFIRM=1 \
OPENWOP_GCP_PROJECT=<your-project> \
OPENWOP_RUN_SERVICE=<your-cloud-run-service> \
OPENWOP_RUN_REGION=<region> \
OPENWOP_FIREBASE_TARGET=<hosting-target> \
OPENWOP_PUBLIC_BASE_URL=https://<your-domain> \
bash deploy/gcp/up.sh
```

Before the live run, copy
`frontend/react/.env.production.example` to `.env.production` and fill in your
`VITE_BRAND_*` values. `scripts/check-branding.sh` intentionally fails if the
built bundle still contains stock OpenWOP title/favicon/domain/instance
defaults. For existing Cloud Run services, the helper uses merge-style
`--update-secrets` / `--update-env-vars`; keep using those forms for one-off
changes and avoid `--set-*`, which replaces the whole binding set.

## Upgrading (operator contract — ADR 0052)

openwop-app ships as **immutable `vX.Y.Z` releases** (the `/install/` download's
`latest` alias points at the newest). Upgrading an existing install:

1. **Back up your database first.** Upgrades are **forward-only** — there are no
   down-migrations. Rollback = redeploy the prior version's image **and** restore the
   pre-upgrade snapshot (ADR 0052 §D3).
2. **Plan it:** `node scripts/upgrade-plan.mjs <your version> [<target>]` reads
   `releases.json` and prints each step: any **required stop** you must land on first
   (`requiredStop`, ADR 0052 §D2), and whether you must **stop every old instance**
   before the new one starts (`rollingSafe: false`, §D2a). The second applies even
   when you skip past the release that needs it, because its migrations still replay
   on boot. By default there are no required stops, so you can jump several versions
   in one upgrade. A downgrade is refused: restore the backup instead.
3. **Read the release's `#### Upgrading from` block** in `CHANGELOG.md` for breaking
   config/env changes and any manual action.
4. **Deploy the new image** (backend first, then frontend — see §6/§7). DB **schema**
   migrations (`__schema_version`) and **app** migrations (`__app_meta`) run
   automatically on boot, in order, idempotently — an instance on any prior version
   catches up in one start.
5. **Verify:** `curl https://<host>/api/readiness` returns `200` with
   `"version": "<the version you shipped>"`, then smoke the changed surface.

**Upgrade window (ADR 1201 D8).**

- **Today (before 1.0):** an install on **any published release**, back to
  v0.1.0, upgrades to the current release by following `upgrade-plan.mjs`. There
  is no install telemetry, so no release is assumed to be unused.
- **From 1.0:** an install on any release published in the **last 12 months**
  upgrades directly. An older install goes through a named **upgrade stop**: a
  release marked `requiredStop` whose reason says it is the upgrade stop for its
  year. The release manager names one at least once every 12 months, and the
  release notes say which it is.
- **What is tested:** `node scripts/upgrade-plan.mjs --fixture-set` prints the
  releases an upgrade fixture must start from, computed from `releases.json`:
  the oldest release, every release that changed how migrations run (not
  rolling-safe, a required stop, or `migrationRunnerChange` set), and the three
  newest. Today: 0.1.0, 0.2.0, 0.11.0, 0.14.0, 0.21.0, 0.22.0, 0.23.0.
- **Fixture plan:** for each release in the set, a database is built by booting
  that tag's backend against an empty Postgres (and SQLite) and running a fixed
  seed workload, then dumped. The fixture test restores each dump, boots the
  current backend, and checks that it starts, migrates to the current schema
  and app-migration versions, and reads the seeded runs back. The dumps are not
  built yet; until they are, the promise rests on the forward-only, idempotent
  migrations and `_legacyDbFixture.ts` (a current schema rewound to an old
  version number), which does not reproduce an old release's real tables.
- **When cutting a release** that changes how migrations run (the runner, its
  lock, its version stamps), set `migrationRunnerChange` to a one-line reason.
  The release that first ships the ADR 1163 migration lock (in `[Unreleased]`
  today) is the next one that needs it.

**Rolling (multi-instance) deploys:** a migration in a `MINOR` release MUST be safe
for the prior binary running concurrently (additive / expand-then-contract) — old and
new revisions briefly serve traffic together during a Cloud Run rollout. A migration
that can't be made rolling-safe MUST ship as a `MAJOR` and be recorded
`rollingSafe: false` with a `rollingUnsafeReason` (§D2a), so the planner tells every
operator crossing it to stop the old binary. (v0.2.0 is the one such release; it
shipped as a `0.x` minor, and the manifest gained the field on 2026-10-24.)

**Versions:** the running app version is the SSoT in `/VERSION` (mirrored into
`src/version.ts` + both `package.json`s by `/cut-app-release`), advertised as
`service.version` at `/.well-known/openwop` and `version` at `/readiness`. Pre-1.0
(`0.x`): a `0.MINOR` bump MAY carry breaking changes.

## From the in-memory tier to durable storage

The app has two planes, and only one defaults to non-durable:

- **Control plane** — runs, the event log (replay/fork backbone), suspensions,
  and BYOK secrets. Already production-capable: set
  `OPENWOP_STORAGE_DSN=postgres://…` (Cloud SQL) and the durable store runs
  schema migrations on boot. No code change.
- **Host data-plane surfaces** — `ctx.storage.{kv,table,cache,blob,queue}`,
  `ctx.db.{sql,vector,search,nosql}`, `ctx.fs`, `ctx.queueBus`,
  `ctx.observability`. These default to the **in-memory tier**:
  process-local, wiped on restart, single-instance. This is the only
  non-durable part.

### Required env for the production (`auth`) posture

| Var | Value | Why |
|---|---|---|
| `OPENWOP_DEPLOY_POSTURE` | `auth` | Require sign-in for managed-tier turns. |
| `OPENWOP_STORAGE_DSN` | `postgres://…` | Durable control plane (runs, events, secrets). |
| `OPENWOP_PAGE_IMAGE_TTL_S` | `3600` | Optional. Seconds a browser may keep an image shown on a published page (at most 3600, the default). It is also the longest a withdrawn image can still show on a device that already loaded it. `60` is the shortest useful value. |
| `OPENWOP_BYOK_KMS_KEY` | `projects/…/cryptoKeys/…` | **Mandatory in `auth`.** Signed-in tenant secrets get KMS-envelope encryption. The backend now **refuses to boot** in the `auth` posture without it — it will not silently fall back to the ephemeral/plaintext secret store. |
| `OPENWOP_AUTHORIZATION_ENFORCEMENT` | `true` | **Required in `auth` (ADR 0981).** RFC 0049 membership enforcement on the protocol surface: shared-workspace members hold only their role's scopes. The backend **refuses to boot** in `auth` without it. Before turning it on, read `GET /host/openwop-app/operations/profile-census` (superadmin) under real traffic: it lists who enforcement would deny. Personal workspaces are unaffected. To accept the risk instead, set `OPENWOP_ALLOW_UNENFORCED_AUTHORIZATION=true`, which is also how the census gathers data before you enforce. `scripts/preflight-deploy.sh` (Gate 5c) reads the live service env and refuses the deploy **before the build** when either decision is missing, naming the variable. |
| `OPENWOP_SUPERADMIN_REQUIRE_MFA` | `true` | **Required in `auth` whenever `OPENWOP_SUPERADMIN_TENANTS` is set (ADR 0981).** Enable TOTP on the identity project, have every listed superadmin enroll (Settings → Security) and sign in again with the factor, then set it. Break-glass stays exempt. The backend **refuses to boot** without it unless `OPENWOP_ALLOW_SUPERADMIN_WITHOUT_MFA=true` accepts the risk. |
| `OPENWOP_BYOK_ENCRYPTION_KEY` | `printf '%s' "$(openssl rand -hex 32)"` | **Required in the `auth` posture, INCLUDING when `OPENWOP_BYOK_KMS_KEY` is set.** The two are not alternatives: KMS envelope-encrypts signed-in tenant secrets, while the local-AES path keeps its own master key and is still reached at boot. Setting only KMS fails closed with *"BYOK local-AES master key is not configured in production"* (SEC-3 refuses to mint a throwaway disk key — one generated on a fresh Cloud Run instance is unrecoverable across restarts and gives false at-rest assurance). Only `OPENWOP_BYOK_EPHEMERAL=true` deploys, like the live demo, skip it. **Never change it in place once live** — anything encrypted under it becomes unreadable. To rotate, give the new key a new `OPENWOP_BYOK_ENCRYPTION_KEY_ID`, keep the old one in `OPENWOP_BYOK_ENCRYPTION_KEY_PREVIOUS` until the re-wrap job reports done, retire every older revision (no instance of a pre-rotation revision may still be running: a superseded instance outlives its traffic and its deleted revision, ADR 0802, and keeps writing under the old key after the job reports done), then remove it (ADR 1183 § Operator rotation procedure). Use `printf '%s'`, not a bare pipe: see the secret-seeding note below. |
| `OPENWOP_BYOK_ANON_PERSIST` | `on` (default off) | **Optional, ephemeral deploys only (ADR 1202).** With `OPENWOP_BYOK_EPHEMERAL=true`, anonymous visitors' keys are stored encrypted (KMS v3 when `OPENWOP_BYOK_KMS_KEY` is set, otherwise the local key, so one of the two must be configured) with an expiry of `OPENWOP_BYOK_ANON_SECRET_TTL_HOURS` (default 24, 1..168), instead of in one instance's memory. Expired rows are unreadable at once and the retention sweep purges them; sign-in carries them to the user's account (KMS only, never over a key the user already has) or drops them. **Turn it on only after every older revision has stopped serving** (ADR 0802): an older revision's sign-in fold would move the rows unreadably. These rows are not re-wrapped on a local-key rotation: keep a retired local key for at least the TTL after rotating. |

### Sessions and sign-in (ADR 0833)

| Var / behaviour | Default | What to know |
|---|---|---|
| `OPENWOP_SESSION_ABSOLUTE_MAX_HOURS` | `720` (30 days) | No signed-in session outlives its last IdP verification by more than this. A user whose SPA sends a valid Firebase bearer is re-stamped daily and never notices. A cookie-only session, such as SAML, ends at the cap with `401 … details.reason: session_expired`, and the SPA signs the user out with a notice. |
| Logout | — | Ends the session *family* on the server, so a copied cookie stops working too. |
| `OPENWOP_CORS_ORIGINS` unset + production cookies | — | The CSRF guard and the collab socket admit **same-origin only**: the request's own scheme + host + port, or `PUBLIC_BASE_URL`. A cross-origin SPA must list its origin here, as it already must for SSE. |
| SAML ACS | — | Every assertion is single-use, keyed on its signed `Issuer` + `ID`, on both SP- and IdP-initiated logins. The ACS refuses without durable storage. |
| `OPENWOP_TEST_AUTH_ENABLED` | unset | A deployment refuses to boot with it set. "Deployment" means a platform marker, `OPENWOP_DEPLOY_POSTURE=auth`, or a Postgres DSN. There is no override. |

### Optional AI capabilities (off by default — honest-off until configured)

These three surfaces ship **dark by default** and advertise nothing until an operator
wires them. The code + the chat agent personas are already on the image; they just
return a capability-missing result until the matching env is set. All are merge-updates
(`--update-env-vars` / `--update-secrets`), never `--set-*` (see the [§ White-label] note
about preserving live config).

| Capability (ADR) | Env to enable | Notes |
|---|---|---|
| **Code execution** (ADR 0114 + 0146) — the *Code Interpreter* chat agent | **Managed sandbox (recommended for a new deploy — ADR 0114 Phase 8):** `OPENWOP_CODE_EXEC_PROVIDER=e2b` + `OPENWOP_E2B_API_KEY=<e2b key>`. **In-process WASI is OPT-IN in production** (sync the asset AND set `OPENWOP_CODE_EXEC_RUNTIME=wasi`; ADR 0995 D8). **External (self-hosted Code-API):** `OPENWOP_CODE_EXEC_ENDPOINT=https://<your-code-api>` (+ `OPENWOP_CODE_EXEC_KEY`). **Opt out of WASI:** `OPENWOP_CODE_EXEC_RUNTIME=off` | **E2B (ADR 0114 Phase 8)** is the easiest way to get **working code-exec** on a new deploy without standing up a bespoke Code-API service: get an API key from the E2B dashboard, then set `OPENWOP_CODE_EXEC_PROVIDER=e2b` + `OPENWOP_E2B_API_KEY` — the capability lights up (`supported:true`) against E2B's isolated micro-VMs, which genuinely enforce the CPU/mem/fs/network isolation the OPERATOR CONTRACT assumes. It is **operator-validated** against E2B's documented REST API (create → exec → kill; egress SSRF-pinned to the `e2b.dev` eTLD+1), and rides the same per-tenant budget + concurrency cap + HITL approval as every other adapter. **Selection precedence (explicit):** `e2b` (provider + key) → `OPENWOP_CODE_EXEC_ENDPOINT` (Code-API) → in-process WASI → honest-off (`capability_not_provided`). A `provider=e2b` with a MISSING key falls through to the next tier (never a hard error). **WASI** runs CPython in-process under Node's `node:wasi` — a *sound* boundary (no `js` FFI; no host fs/env/network), Python-only, ~36 ms cold start. It needs BOTH `backend/typescript/vendor/python-3.12.0.wasm` (run `bash scripts/sync-pythonwasm.sh`, which vendors the ~25 MB binary) AND, under `NODE_ENV=production`, `OPENWOP_CODE_EXEC_RUNTIME=wasi` — the asset alone no longer switches it on (ADR 0995 D8; before D8 it did, so an image that happened to carry the asset ran code). Without both it stays honest-off → `capability_not_provided` (no false advertisement); the boot log says `code_exec_wasi_requires_optin` when the asset is present but not opted in. The self-hosted **Code-API** (a LibreChat-style service; strong isolation + polyglot) remains the escape hatch when its endpoint is set and no E2B provider is selected; `=off` forces honest-off. **Memory is best-effort under WASI** (a hard cap needs the deferred ADR 0146 Phase 4b; note on Cloud Run `/tmp` is tmpfs/RAM, so guest scratch writes count against instance memory) — size the instance + keep `OPENWOP_CODE_EXEC_MAX_CONCURRENT` (default 8) modest. Captured stdout/stderr is read-capped by `OPENWOP_CODE_EXEC_MAX_OUTPUT_BYTES` (default 1 MB) so a huge print can't OOM the host. Optional: `OPENWOP_CODE_EXEC_LANGUAGES` (external default `python,javascript,typescript,bash,ruby,go`; WASI advertises `python` only), `OPENWOP_CODE_EXEC_MAX_PER_DAY` (per-tenant daily cap, default 100; `0`/unset = uncapped). Execution is gated behind a per-run HITL approval. |
| **Image generation** (ADR 0115) — the *Image Generator* chat agent | `OPENWOP_IMAGE_PROVIDER_ENABLED=true` **and** `OPENWOP_IMAGE_PROVIDER_ENDPOINT=https://<provider>` (+ `OPENWOP_IMAGE_PROVIDER_KEY`) | Flips `imageGeneration.supported` in discovery only when enabled. Per-provider routing: `OPENWOP_IMAGE_PROVIDER_ENDPOINT_<PROVIDER>` / `_KEY_<PROVIDER>` (e.g. `_GOOGLE` for Imagen) override the generic endpoint, so `openai` and `google` can route to their own backends; the generic endpoint is the fallback. SSRF-guarded; the endpoint is never echoed (§D). Without it, `callImageGenerator` returns `host_capability_missing`. |
| **Self-hosted / OpenAI-compatible providers** (ADR 0121 / RFC 0108) — the Keys-page connect form | `OPENWOP_COMPAT_PROVIDER_ENABLED=true` | The operator opt-in that exposes the `/compat-endpoints` config surface (the **Self-hosted / OpenAI-compatible endpoints** card on `/keys`) so tenants can add an Ollama / LM Studio / vLLM / any compat base URL. RFC 0108 is Accepted, so the `aiProviders.selfHosted[]` advertisement is honest once a reachable endpoint is configured. Per-endpoint base URL + optional key are stored via BYOK (the key never returns to the FE); declared capabilities (vision/tools/long-context) are taken from what the tenant sets (the host can't probe a black box). SSRF-guarded. |

All three keep the per-tenant feature posture intact — they are **operator** opt-ins (env on
the service), not per-user toggles. The chat agents (`Code Interpreter`, `Image Generator`)
are already discoverable in the agent picker regardless; they simply gain a working tool once
the capability is wired.

### LLM observability — OTel tracing + browser spans (ADR 0118)

Span export is **env-gated infra** (default off; no toggle). Set
`OTEL_EXPORTER_OTLP_ENDPOINT` on the backend to export the per-turn / per-dispatch
spans (`openwop.chat.turn`, `openwop.provider.dispatch`) to any OTLP collector.
Spans carry **structured attributes only** — provider/model/token/latency and the
allowlisted `openwop.*` metadata — **never** prompt/response bytes, PII, or
credentials (the `safeSpanAttributes` allowlist is the single enforcement point).

- **OpenInference compatibility (Phase 6).** Each span also carries the raw
  `openinference.span.kind` attribute (`LLM` on a provider dispatch), so
  off-the-shelf GenAI trace viewers — **Arize Phoenix, Langfuse, Grafana Tempo** —
  classify the span without any openwop-specific config. It's a fixed closed enum
  outside the `openwop.*` namespace (no content/credential risk by construction).
- **Optional Langfuse sink (Phase 4).** `OPENWOP_LANGFUSE_HOST` /
  `_PUBLIC_KEY` / `_SECRET_KEY` add a second OTLP exporter on the same span tree
  (Basic auth from host-side keys — never on the wire).
- **Browser-side OTel (Phase 6).** Set `VITE_OTEL_EXPORTER_OTLP_ENDPOINT` **at
  frontend BUILD time** (`.env.production` / build env) to lazily bootstrap
  `@opentelemetry/sdk-trace-web` in the SPA. It auto-instruments the SPA's own
  `fetch` calls, so a browser-perceived request span becomes the **parent** of the
  matching backend span — client-perceived latency correlates directly with the
  server trace. Browser spans carry **only route/timing/status** (no PII, no
  bodies). The **collector must accept CORS from the SPA origin**. The whole
  OTel-web SDK ships in a **separate lazy async chunk** — unset ⇒ zero entry-bundle
  cost, no browser tracing. (The cross-origin `*.run.app` SSE stream deliberately
  does NOT get a `traceparent` header — that would trip a CORS preflight and break
  SSE.)

### Headless profile — no rendering client (ADR 0168 Part A)

The backend is headless-by-construction (zero browser-global runtime deps; the SPA is purely a
view over the API), and the Bearer-token path (`OPENWOP_API_KEYS` + `OPENWOP_AUTH_DISABLE_COOKIES=true`)
already drives it without a browser (curl / the `@openwop` SDK / the conformance harness). For a
deployment with **no rendering client**, set the profile so `/.well-known/openwop` stays honest:

> **A bare `gcloud run services update` does not take effect anywhere in this file (CE-16, 2026-10-05).**
> `scripts/deploy.sh` routes traffic BY NAME, so the service's traffic spec pins one
> revision and any `services update` mints a new revision that receives **0%
> traffic** — the change never reaches a request, and gcloud's success line does not
> say so. Run it through **`scripts/update-env.sh KEY=VALUE …`** (other flags after
> `--`, e.g. `-- --update-secrets=NAME=secret:latest`), which verifies the new
> revision (Ready, same commit, every value) and shifts 100% to it by name. If you
> run gcloud directly, follow it with
> `gcloud run services update-traffic <service> --to-revisions <new-revision>=100`.

```
gcloud run services update openwop-app-backend \
  --update-env-vars OPENWOP_PROFILE=headless \
  --region us-central1 --project openwop-dev
```

`OPENWOP_PROFILE=headless` withholds the three **client-presentation** surfaces — `uiPlugins`
(the RFC 0117 iframe RPC seam), `realtimeVoice` (browser mic capture), and the `chatWidget`
public embed gateway — from BOTH the discovery advert AND their route mounts (a smaller attack
surface; advertise only what a no-client deploy serves). **Everything else is unchanged** — runs,
workflows, agents, the RFC 0005 conversation primitive, dispatch, storage, auth. `OPENWOP_PROFILE=full`
(the default) is exactly today's behavior. A per-capability override `OPENWOP_PRESENTATION_<CAP>=on|off`
(`UIPLUGINS`/`REALTIMEVOICE`/`CHATWIDGET`) beats the profile for a mixed deploy (e.g. headless but
keep uiPlugins). All merge-updates (`--update-env-vars`), never `--set-*`.

### Making host surfaces durable (horizontal scale)

Until the data-plane surfaces are backed by shared stores, you **cannot run more
than one backend instance** safely — two instances see two divergent
`ctx.storage.kv`.

> **ADR 0867 (2026-10-09).** On a scale-out host (`K_SERVICE` or another platform
> marker, or `OPENWOP_INSTANCE_TOPOLOGY=multi`), v2 discovery now WITHHOLDS every
> storage family whose backend is process-local, and the boot log says which
> (`storage_families_withheld_process_local`). Set `OPENWOP_INSTANCE_TOPOLOGY=single`
> only when the service is pinned to one instance. A selected engine (`postgres`
> sql, `pgvector`, `s3`, `gcs`) must pass a boot check before the process listens.
> Production (`openwop-dev`) runs:
>
> ```bash
> OPENWOP_SURFACE_BACKEND=durable
> OPENWOP_SURFACE_OBSERVABILITY=memory
> OPENWOP_SURFACE_SQL=postgres     OPENWOP_SQL_PG_DSN=<secret openwop-storage-dsn>     OPENWOP_SQL_PG_POOL_MAX=2
> OPENWOP_SURFACE_VECTOR=pgvector  OPENWOP_VECTOR_PG_DSN=<same secret>  OPENWOP_VECTOR_PG_DIM=256  OPENWOP_VECTOR_PG_POOL_MAX=1
> OPENWOP_SURFACE_BLOB=gcs         OPENWOP_BLOB_GCS_BUCKET=openwop-dev-host-blob
> ```
>
> Each engine's pool is counted per instance by `preflight-deploy.sh` Gate 5.
> (The vector pool was 2 in the ADR's planning table; the live revision runs 1 —
> read from rev `00924-w5c`'s env, 2026-10-09.)
>
> **ADR 0868 (2026-10-09).** The `durable` surfaces read a key range a PAGE at a
> time (`Storage.kvListPage`), not the whole range: a table page reads
> `limit + 1` rows, a queue receive at most 8, `count` is counted by the
> database. Two knobs, both optional:
>
> ```bash
> OPENWOP_TABLE_QUERY_MAX_LIMIT=1000      # most rows one tableStorage.query returns (default 1000); callers page with nextCursor
> OPENWOP_SURFACE_SCAN_WARN_ROWS=5000     # surface_scan_heavy fires when one read pulls this many rows…
> OPENWOP_SURFACE_SCAN_WARN_MS=500        # …or takes this long
> ```
>
> `surface_scan_heavy` (`{op, family, rows, ms}`, no tenant id) is the signal that
> a tenant's data has outgrown a scan — a filtered table query, an fs listing,
> a durable vector/search/nosql read. Watch it before adding an index.
>
> **ADR 0871 (2026-10-10).** An hourly gauge logs how big the surfaces are, so
> growth shows before `surface_scan_heavy` fires: `surface_rows_gauge` per durable
> family and, with pgvector, `vector_rows_gauge` (with the extension version). A
> pgvector query at or over the warn threshold logs `vector_query_slow`. All
> optional:
>
> ```bash
> OPENWOP_STORAGE_GROWTH_GAUGE=false             # turn the hourly gauge off (default on)
> OPENWOP_SURFACE_ROW_TRIGGER=100000             # rows per tenant per family counted as "over" (T1)
> OPENWOP_VECTOR_NAMESPACE_TRIGGER=50000         # vectors per namespace counted as "over" (T3)
> OPENWOP_VECTOR_QUERY_WARN_MS=200               # vector_query_slow threshold
> OPENWOP_VECTOR_PG_STATEMENT_TIMEOUT_MS=30000   # statement_timeout on the vector pool
> ```
>
> Re-check the three deferred decisions with
> `node scripts/measure-storage-growth.mjs --days 7` (exit 0 clear, 1 triggered,
> 2 unmeasured).

Each surface is selected through a backend seam
(`backend/typescript/src/host/surfaceBackends.ts`); the wire shape is identical
whichever backend is chosen:

```bash
OPENWOP_SURFACE_BACKEND=<id>   # global default for every portable surface
OPENWOP_SURFACE_KV=<id>        # per-surface override (KV, TABLE, CACHE, BLOB,
                               # QUEUE, SQL, VECTOR, SEARCH, NOSQL, FS,
                               # QUEUEBUS, OBSERVABILITY)
```

In the `auth` posture the boot guard (ADR 0195, corrected by ADR 0636) requires
every surface that **has** a durable adapter to use one. Two do not have one under
the `durable` id — `blob` (only `s3`) and `observability` (none) — so the working
auth configuration is:

```bash
OPENWOP_SURFACE_BACKEND=durable
OPENWOP_SURFACE_OBSERVABILITY=memory        # no durable adapter exists; not counted
OPENWOP_SURFACE_BLOB=s3                     # + OPENWOP_BLOB_S3_* — or:
OPENWOP_SURFACE_BLOB=memory                 #   ephemeral uploads, acknowledged BY NAME:
OPENWOP_ALLOW_INMEMORY_SURFACES=blob
```

The acknowledgement is a comma list of surface keys; `true` also boots but makes
**every** surface ephemeral, which is the case the guard exists to catch. Both boot
errors print the exact lines to add.

**Upgrade ordering (ADR 0636):** the list form is understood from `093014619`
onward; every older backend reads the hatch as a strict `=== 'true'`, so
`=blob` on an older revision REFUSES TO BOOT. Set the list form in the same deploy
that ships the new code — never as a config-only update to a revision that
predates it.

Shipped backends:

- `memory` — the in-memory tier (default; process-local, wiped on restart).
- `durable` — backs **`kv`, `cache`, `table`, `queue`, `queueBus`, `vector`,
  `search`, `nosql`, `fs`, `sql`, and `memory`** (`OPENWOP_SURFACE_<KEY>=durable`;
  NOT `blob` or `observability` — see the `auth` note above). Real adapters
  over the shared `Storage` (whatever `OPENWOP_STORAGE_DSN` points at — sqlite or
  Postgres), so they survive restarts and are consistent across instances.
  Cloud-agnostic. See `backend/typescript/src/host/durable/`.
  - `kv` / `cache`: `atomicIncrement` and `cas` are atomic **across instances**
    via `Storage.kvCompareAndSwap` (an in-process per-key lock additionally
    coalesces same-instance contention). `table` enforces its
    schema-on-first-insert durably and paginates by cursor.
  - `queue` / `queueBus`: FIFO via a durable monotonic sequence; delivery is
    **at most once across instances** (a consumer claims the head with an atomic
    `kvDelete`). `queueBus` tracks in-flight messages by deliveryToken with
    ack / nack-requeue / deadLetter (`<subject>.dlq`) and `fromBeginning`
    stream snapshots.
  - `vector` / `search` / `nosql` / `fs`: durable + cross-instance, with the
    exact in-memory semantics (cosine kNN, bag-of-words ranking, exact-match
    document filters with `$`-operator injection refused, sandboxed virtual fs).
  - Cross-tenant isolation (CTI-1) is enforced by per-tenant key prefixes on
    every durable surface and verified by a dedicated isolation test sweep.
  - `sql` (`OPENWOP_SURFACE_SQL=durable`): a per-tenant **SQLite file** under
    `<dataDir>/host-sql/` (durable + fully isolated; non-parametric SQL refused,
    RFC 0018). Single-node. For **cross-instance** SQL use
    `OPENWOP_SURFACE_SQL=postgres` (the `postgres` backend, below).
  - Trade-offs (documented, in-memory tier): `table`/`nosql` `query` and the
    `durable` `vector`/`search` are O(n) prefix scans. For scale, point those at
    the dedicated engines below instead.
    `queueBus` nack re-publishes at the tail (visibility-timeout-style).

- Scale / cross-instance engines (optional, replace the `durable` data adapters):
  - `postgres` — backs **`sql`** (`OPENWOP_SURFACE_SQL=postgres`). `host.db.sql`
    over shared PostgreSQL 15+ with **tenant-authenticated SQL sessions** and
    exact-ID hashed schemas; the cross-instance counterpart to durable
    sql. Non-parametric SQL refused (RFC 0018); `lastInsertRowid` is 0 (use
    `RETURNING`). Env: `OPENWOP_SQL_PG_DSN`, stable secret binding
    `OPENWOP_SQL_PG_ROLE_PASSWORD_KEY` (at least 32 characters), and
    `OPENWOP_SQL_PG_POOL_MAX >= 2`. The DSN's provisioning user needs database
    `CREATE` and `CREATEROLE`; on PostgreSQL 15 a non-superuser provisioner also
    needs `INHERIT` so its one-way tenant membership can erase tenant-owned
    objects. PostgreSQL 16+ uses explicit membership `INHERIT`/`SET` options.
    Pack SQL authenticates as a separate restricted
    role. The pool limit includes one provisioning connection and every tenant
    session combined. `max_prepared_transactions` must remain 0. Do not grant
    PUBLIC access to host data or SECURITY DEFINER functions. Live-validated by the `pg-sql-live`
    CI job. See `backend/typescript/src/host/sql/`.

    **Upgrade from the legacy schema-only adapter (ADR 0867 correction).** Before
    activation, inventory and back up every populated `tenant_*` schema. The old
    lowercase/punctuation/truncation naming collided, so map each schema to its
    exact original tenant identity and resolve ambiguities from operator records;
    never infer ownership from its sanitized name. Keep a maintenance hold during
    migration. Provision the target restricted role/schema through the trusted
    `createPgSqlRuntime` operator API, export with `pg_dump --schema=<legacy>
    --no-owner --no-privileges`, review the SQL to target only the new hashed schema
    (omit schema creation, which the provisioner owns), and restore as that
    tenant's restricted role. Verify all tables, sequences, views, routines and
    row counts against the export before removing the legacy schema. Keep the
    export for recovery. Boot refuses populated legacy schemas until this is
    complete; it never deletes or silently ignores their data. Reuse the same
    dedicated role password key across revisions; rotating it requires a held,
    explicit role-credential migration. Account erasure disables the login,
    closes its sessions, removes its schema and large objects, and retains a
    disabled role tombstone to prevent overlapping revisions recreating data.
  - `opensearch` — backs **`search`** (`OPENWOP_SURFACE_SEARCH=opensearch`).
    `host.db.search` over OpenSearch/Elasticsearch (BM25, real indexing) via the
    HTTP API; dependency-free (`fetch`); per-(tenant,index) physical index.
    Env: `OPENWOP_SEARCH_OS_ENDPOINT` (+ `_USERNAME`/`_PASSWORD` or `_API_KEY`,
    `_INDEX_PREFIX`). See `backend/typescript/src/host/search/`.
    **Physical index names are `<prefix>v2.<base32(tenant)>.<base32(index)>`**
    (`physicalIndexName`), an injective mapping. Builds before this note used a
    lossy `<prefix><tenant>-<index>` (lowercased, other characters → `-`) that let
    tenant `a-b` + index `c` share tenant `a` + index `b-c`'s index. Do NOT enable
    this backend on a build older than the `v2.` naming. If you are upgrading a
    deployment that already ran it, re-index into the `v2.` names and then drop the
    old-scheme indexes; the new build never reads them.
  - `pgvector` — backs **`vector`** (`OPENWOP_SURFACE_VECTOR=pgvector`).
    `host.db.vector` over Postgres + pgvector (`<=>` cosine; an EXACT per-tenant
    scan today — no ANN index is built, see ADR 0867), fixed embedding dimension.
    Creates the extension on first use. Env: `OPENWOP_VECTOR_PG_DSN`,
    `OPENWOP_VECTOR_PG_DIM` (+ `_TABLE`). See `backend/typescript/src/host/vector/`.
    The SQL is unit-test-pinned; validate end-to-end against a live pgvector
    (CI service container) before production use.

- `gcs` — backs **`blob`** (`OPENWOP_SURFACE_BLOB=gcs`; ADR 0867). Google Cloud
  Storage over the JSON API, **keyless**: it authenticates as the workload's own
  service account (metadata server) and signs V4 presigned URLs with IAM
  `signBlob`. Needs `roles/storage.objectAdmin` on the bucket and
  `roles/iam.serviceAccountTokenCreator` for the account on itself. Env:
  `OPENWOP_BLOB_GCS_BUCKET` (+ `_PREFIX`, `_PRESIGN_TTL_SECONDS`, `_SIGNER_EMAIL`).
  Use it where an org policy forbids service-account keys (the S3-interop route
  below needs an HMAC key).

- `s3` — backs **`blob`** (`OPENWOP_SURFACE_BLOB=s3`). `host.blobStorage` over
  any S3-compatible object store (AWS S3, GCS S3-interop, Cloudflare R2,
  Backblaze B2, MinIO). `presign()` returns a **real** SigV4-presigned URL the
  client uses directly against the bucket (no host bandwidth, no synthetic
  token). Dependency-free (node:crypto SigV4 + `fetch`); cloud-agnostic via
  endpoint config. See `backend/typescript/src/host/blob/`. Required env:
  `OPENWOP_BLOB_S3_BUCKET`, `OPENWOP_BLOB_S3_ACCESS_KEY_ID`,
  `OPENWOP_BLOB_S3_SECRET_ACCESS_KEY` (+ optional `_REGION` / `_ENDPOINT` /
  `_FORCE_PATH_STYLE` / `_SESSION_TOKEN` / `_PREFIX` / `_PRESIGN_TTL_SECONDS`).
  Boot fails fast if `blob=s3` but config is incomplete.

**Every** portable host surface now has a real backend: `durable` for
kv/cache/table/queue/queueBus/vector/search/nosql/fs/sql, `s3` for blob, plus
optional `opensearch`/`pgvector` scale engines; `observability` routes to the
structured logger / OTel. Only the `memory` defaults remain non-durable. Any
other id (`redis`, Postgres-schema-per-tenant `sql`, …) or new surface requires a
**registered adapter** — implement the surface interface against the real store
and `registerSurfaceAdapter(...)` per the seam file header (`durableKv.ts` /
`s3Blob.ts` are the reference patterns). **The backend refuses to boot if a
selected backend has no adapter** — it will not silently serve the in-memory store
when durability was requested. As real adapters land, each surface's advertised
`implementation` in `/.well-known/openwop` flips from a non-durable tag to the
backend id, and the UI non-durable badge self-clears.

## Prerequisites

- GCP project `openwop-dev` exists. Owner = `admin@myndhyve.ai`.
- Firebase project linked to `openwop-dev` (hosting target).
- Domain `openwop.dev` controlled at GoDaddy with editable DNS.
- gcloud CLI ≥ 510, firebase CLI ≥ 15, openssl, jq, node ≥ 22 locally.

```bash
gcloud config set account admin@myndhyve.ai
gcloud config set project openwop-dev
```

## 1. Attach a billing account

Cloud Run + Artifact Registry + Cloud Build all require billing.

```bash
gcloud beta billing accounts list                       # find an account
gcloud beta billing projects link openwop-dev \
  --billing-account=<ACCOUNT_ID>
```

## 2. Enable required APIs

```bash
gcloud services enable \
  run.googleapis.com \
  artifactregistry.googleapis.com \
  cloudbuild.googleapis.com \
  secretmanager.googleapis.com \
  cloudscheduler.googleapis.com \
  firebasehosting.googleapis.com
```

## 3. Override the `allowedPolicyMemberDomains` org policy

The myndhyve.ai org policy denies `allUsers` IAM bindings, which blocks
public Cloud Run invocations. Override at the project level (does not
affect the org-wide policy).

```bash
cat > /tmp/allow-all-users.yaml <<'EOF'
constraint: constraints/iam.allowedPolicyMemberDomains
listPolicy:
  allValues: ALLOW
EOF
gcloud resource-manager org-policies set-policy /tmp/allow-all-users.yaml \
  --project=openwop-dev
# Propagation takes ~2 min. Test with: gcloud run services add-iam-policy-binding
```

## 4. Grant the Compute SA the Cloud Build roles

`gcloud run deploy --source` uses Cloud Build, which runs as the default
Compute SA (`<project-number>-compute@developer.gserviceaccount.com`).
It needs to read source, push images, write logs, AND access deploy-time
secrets.

```bash
PROJECT_NUMBER=$(gcloud projects describe openwop-dev --format='value(projectNumber)')
SA="${PROJECT_NUMBER}-compute@developer.gserviceaccount.com"

for role in \
  roles/storage.objectViewer \
  roles/artifactregistry.writer \
  roles/logging.logWriter; do
  gcloud projects add-iam-policy-binding openwop-dev \
    --member="serviceAccount:$SA" \
    --role="$role" --condition=None
done
```

## 5. Generate + push session/admin secrets

```bash
SESSION_SECRET=$(openssl rand -hex 32)
ADMIN_TOKEN=$(openssl rand -hex 16)

# `echo -n` / `printf '%s'` is load-bearing — NOT decoration. A bare
# `openssl rand -hex 32 | gcloud secrets create --data-file=-` stores openssl's
# TRAILING NEWLINE, so the secret is 65 bytes and every consumer sees the `\n`.
# `OPENWOP_BYOK_ENCRYPTION_KEY` is validated `^[0-9a-f]{64}$` and rejects it by
# name; the admin token is not, so it just fails a length check inside
# timingSafeEqual and every admin request 401s with nothing in the log pointing
# at the secret. (The host now trims these at read and warns once — see
# `src/host/secretEnv.ts` — but the stored value should still be exact.)
echo -n "$SESSION_SECRET" | gcloud secrets create openwop-session-secret --data-file=-
echo -n "$ADMIN_TOKEN"    | gcloud secrets create openwop-admin-token   --data-file=-

# Save ADMIN_TOKEN — Cloud Scheduler step 9 needs it.
echo "ADMIN_TOKEN=$ADMIN_TOKEN"

# Grant the runtime SA secret-accessor on both secrets
for secret in openwop-session-secret openwop-admin-token; do
  gcloud secrets add-iam-policy-binding $secret \
    --member="serviceAccount:$SA" \
    --role="roles/secretmanager.secretAccessor"
done
```

## 6. Deploy the Cloud Run backend

The Dockerfile lives at the repo root (`Dockerfile`) and expects the build
context to be the repo root (`.`), so it can COPY `backend/typescript/...`,
`providers.json`, and the vendored `schemas/`, `packs/`, and `conformance-fixtures/`.

> **⚠️ The command below is the FIRST-TIME / from-scratch bring-up only.**
> It sets the Phase-1 config (`OPENWOP_STORAGE_DSN: memory://`, just the
> session + admin secrets). **Do NOT re-run it to ship a code update to an
> already-live service** — `--env-vars-file` and `--set-secrets` *replace*
> (not merge), so re-running it wipes everything §14 and later steps added.
> The live `openwop-app-backend` currently binds **7 secrets** (session,
> admin, the real `openwop-storage-dsn`, both VAPID keys, `minimax-api-key`,
> `openwop-messaging-bridge-token`) plus OIDC + KMS env — running the
> from-scratch command against it would drop the real DB, the managed
> "Try it free" key, Web Push, and messaging in one shot. To ship new code,
> use **[Redeploying new code to the live service](#redeploying-new-code-to-the-live-service)** below. `gcloud run services describe openwop-app-backend --region us-central1 --format='value(spec.template.spec.containers[0].env)'` is the source of truth for what's bound.

```bash
# Pull latest pack versions from the registry so we always deploy the
# most recently-patched packs (e.g., http@1.1.2 with the deterministic
# idempotency-key safety-fix, not http@1.1.1).
PACKS=$(for p in ai data http mcp triggers integration a2a agents crypto db files flow hitl messaging obs rag storage; do
  v=$(curl -s "https://packs.openwop.dev/v1/packs/core.openwop.$p/index.json" | jq -r '.latest')
  echo "core.openwop.$p@$v"
done | paste -sd,)

cat > /tmp/openwop-env.yaml <<EOF
NODE_ENV: production
OPENWOP_STORAGE_DSN: memory://
OPENWOP_BYOK_EPHEMERAL: "true"
OPENWOP_COOKIE_SECURE: "true"
OPENWOP_STRICT_REGISTRY: "true"
OPENWOP_API_KEYS: ""
OPENWOP_INSTALL_PACKS: "$PACKS"
EOF

# Two production-behavior knobs to know about in the env above:
#  - OPENWOP_ENABLE_CONFORMANCE_NODES — deliberately ABSENT above. Conformance-only node typeIds
#    (core.conformance.mock-agent, conformance.secret.echo, …) are OFF by
#    default under NODE_ENV=production so a fork doesn't expose them; the
#    reference deploy IS a conformance target, so it MUST opt back in here (else
#    /.well-known/openwop stops advertising capabilities.conformance.mockAgent
#    and black-box conformance runs fail).
#    CORRECTED 2026-09-29 — MEASURED: the live app.openwop.dev service does NOT
#    set this (unset + NODE_ENV=production ⇒ the nodes are not registered), and
#    the RFC rows that need them are certified against the colocated companion
#    image (ADR 0745 D4), not the live multi-tenant host. Do NOT set it on a
#    deployment real tenants use: these nodes resolve secrets under the run's
#    tenant. Since the same date they resolve ONLY the conformance canary refs
#    (CONFORMANCE_SECRET_REFS), but they remain test machinery, not product.
#  - OPENWOP_API_KEYS entries are `<key>` or `<key>:<tenant>` (ADR 0561). A BARE
#    key is scoped to the `default` tenant; cross-tenant operator access must be
#    written explicitly as `<key>:*`. Before ADR 0561 every configured key got
#    the wildcard implicitly, so a deployment upgrading from that behaviour must
#    append `:*` to any key it expects to read across tenants.
#  - OPENWOP_API_KEYS: "" is correct for this cookie-per-visitor posture — the
#    API-key path (a wildcard-tenant admin credential) stays disabled and the
#    built-in dev-token is withdrawn in prod. /readiness stays green because the
#    deploy is NOT bearer-enforced (no OPENWOP_AUTH_ENFORCE_BEARER). A deploy
#    that DOES set OPENWOP_AUTH_ENFORCE_BEARER=true MUST also provide a bearer
#    path (OPENWOP_API_KEYS or OIDC) + an OPENWOP_INTERNAL_TOKEN for sub-runs.

# Multi-instance is safe: the host-extension stores (Kanban / roster /
# org-chart / RFC 0083 trigger bridge) are READ-THROUGH on the durable kv
# table — every read/write hits storage, so instances stay consistent. (Before
# that hardening they were a boot-hydrated in-memory cache, which required
# pinning to `--max-instances=1`; if the live service is still pinned, restore
# the RECONCILED multi-instance value with `gcloud run services update …
# --max-instances=5` (NOT 10 — see the pg connection budget note below).
#
# VOICE + multi-instance (CS-VX-1, 2026-07-09): the realtime session registry
# is durable (a Gemini /tool-call landing on a non-minting instance recovers
# its binding), but the live AUDIO plumbing — walkie buffers, the OpenAI
# sideband WebSocket, firewall seen-sets — is inherently instance-local. If
# realtime voice is enabled on a multi-instance service, ALSO enable Cloud Run
# session affinity so a call's requests stick to one instance:
#   gcloud run services update openwop-app-backend --session-affinity \
#     --region us-central1 --project openwop-dev
# (Best-effort affinity; the durable registry covers the tool-call edge when
# affinity misses.)
# ⚠ PG CONNECTION BUDGET (ADR 0481 Gate A / ADR 0335): the pool rule is
# OPENWOP_PG_POOL_MAX × --max-instances ≤ max_connections − ~3.
# db-f1-micro allows ~25 connections, so the reconciled posture is
# OPENWOP_PG_POOL_MAX=4 with --max-instances=5 (4×5=20 ≤ ~22). The default
# poolMax is 10 — deploying with defaults at --max-instances=10 would demand
# 100 connections, 4× the tier. Verify the LIVE posture on deploy day:
#   gcloud run services describe openwop-app-backend --region us-central1 \
#     --format='value(spec.template.metadata.annotations.autoscaling.knative.dev/maxScale)'
#   (and confirm OPENWOP_PG_POOL_MAX=4 in the service env.)
#
# ⚠ A TAGGED REVISION COSTS A FULL POOL, EVEN AT 0% TRAFFIC. The budget above
# counts `pool × maxScale + tags × pool`, because a tagged revision stays
# routable and is kept warm with its own connections. MEASURED 2026-09-15 on
# kicktodo: a single `harden` tag left on a 0%-traffic revision took the sum to
# `4×5 + 1×4 = 24 > 22 usable` and preflight ABORTED the next deploy — correctly.
# The tag was read as "traffic-inert", which it is for traffic and is not for
# connections.
#   Rule: verify an env-only revision on its tagged URL and REMOVE the tag in the
#   SAME step (`gcloud run services update-traffic <svc> --remove-tags <tag>`),
#   before anyone else preflights. Reads of a revision — `revisions describe`,
#   boot logs — need no tag at all.
#
# ⚠ A BIGGER CLOUD SQL TIER DOES NOT RAISE `max_connections`. Upgrading
# `db-f1-micro` → `db-custom-1-3840` (2026-09-15) left `max_connections` at 25,
# so the usable 22 is unchanged. Capacity and connection budget are independent
# knobs on this tier — do not treat a tier bump as headroom for more instances,
# tags, or a larger pool. Re-read `max_connections` after any tier change rather
# than inferring it.
#
# CORRECTED 2026-10-02 — "a bigger tier does not raise max_connections" is NOT
# general. On openwop-app-pg, which sets no `max_connections` flag, the same
# change (db-f1-micro → db-custom-1-3840) raised it 25 → 100 (`SHOW
# max_connections`, 3 reserved). The 2026-09-15 reading above was taken on the
# kicktodo deployment's instance; whether it pinned the value with a database
# flag was not recorded. The instruction stands and is the point: read it with
# SHOW after the change, then put that number in OPENWOP_PG_MAX_CONNECTIONS.
gcloud run deploy openwop-app-backend \
  --source . \
  --region us-central1 \
  --allow-unauthenticated \
  --memory=512Mi --cpu=1 --concurrency=80 --max-instances=5 \
  --port=8080 --timeout=300 \
  --env-vars-file=/tmp/openwop-env.yaml \
  --set-secrets="OPENWOP_SESSION_SECRET=openwop-session-secret:latest,OPENWOP_ADMIN_TOKEN=openwop-admin-token:latest"

# Confirm public invocation works (org-policy override from step 3)
gcloud run services add-iam-policy-binding openwop-app-backend \
  --region=us-central1 --member="allUsers" --role="roles/run.invoker"
```

### Redeploying new code to the live service

Once the service exists (post-§14, with its full secret + env set), the
**only safe way to ship a code change** is to rebuild the image while
leaving the running config untouched. `gcloud run deploy` preserves the
current revision's env vars and secret bindings for any flag you omit —
so pass **no** `--env-vars-file`, `--set-env-vars`, or `--set-secrets`.

**Optional pre-deploy: refresh the vendored spec artifacts.** `gcloud run deploy --source .` uploads the repo root, which is the build context. Three artifacts the runtime image needs --- `schemas/`, `conformance-fixtures/`, and `packs/` --- live at the repo root, vendored from the upstream `openwop/openwop` spec corpus. Re-run the matching refresh script below only when the upstream spec changed since the last commit:

| Repo-root source     | Vendored at                                  | Sync script                                       |
|----------------------|----------------------------------------------|---------------------------------------------------|
| `schemas/`           | `schemas/`              | `bash scripts/sync-schemas.sh --tag openwop-conformance/vX.Y.Z` (recorded in `schemas/CORPUS_TAG`, which `check-vendored-schemas.mjs` requires to match the installed suite) |
| `conformance/fixtures/` | `conformance-fixtures/` | `bash scripts/sync-fixtures.sh --tag openwop-conformance/vX.Y.Z` — the tag whose version equals the installed `@openwop/openwop-conformance`, which is what `check-vendored-fixtures.mjs` asserts against |
| `packs/`             | `packs/`                | `bash scripts/sync-packs.sh`    |
| CPython-WASI runtime (pinned download) | `backend/typescript/vendor/python-3.12.0.wasm` | `bash scripts/sync-pythonwasm.sh` — **only when** enabling `OPENWOP_CODE_EXEC_RUNTIME=wasi` (ADR 0146 Phase 4a; ~25 MB, SHA-256-pinned, gitignored) |

The vendored copies are committed to git, so a clean checkout of `origin/main`
already has them. Re-run the relevant sync script only when the canonical
source changed since the last commit and the vendored copy is stale.

> **Both corpus syncs read a TAG, not the sibling clone's working tree.**
> `sync-schemas.sh` and `sync-fixtures.sh` refuse without `--tag` and then
> `git archive` that tag into a scratch dir. So the sibling `../openwop` clone can
> sit on any branch, any commit, dirty or clean — you never check it out at the
> tag (it is shared with other sessions), and you do not need a throwaway
> worktree. `git -C ../openwop fetch --tags` is the only preparation.
>
> **Which tag:** the one whose conformance version equals the **installed**
> `@openwop/openwop-conformance` — `check-vendored-fixtures.mjs` asserts the
> vendored tree against that package, and `check-vendored-schemas.mjs` asserts
> `schemas/CORPUS_TAG` against it. When the two disagree the guards print the
> exact command, tag included. Moving forward is a separate change: bump the pin,
> `npm ci` in `backend/typescript`, then re-vendor at the new tag in the same commit.
>
> Until 2026-09-23 `sync-fixtures.sh` took no tag and copied the clone's working
> tree. With the clone one release ahead of the pin, a failing
> `check-vendored-fixtures` told the reader to run it, and that run vendored the
> wrong release — failing the same guard for the opposite reason.

> **Vendoring a pack is NOT shipping it.** Production runs
> `OPENWOP_STRICT_REGISTRY=true`, so `mountLocalPacks` symlinks every vendored pack
> in and the registry installer then OVERWRITES the ones named in
> `OPENWOP_INSTALL_PACKS` with the pinned version. For any **pinned** pack, merging
> to this repo changes nothing in production — **the registry publish is the ship
> step**, followed by advancing the pin.
>
> This was not theoretical. A sweep on 2026-08-01 found **13** packs whose pinned
> version differed from the vendored one — `core.openwop.ai` was six weeks behind
> (three LLM-exchange waves, image-gen, video-gen, ADR 0458 P2, all merged and never
> executed), `core.openwop.http` a full major version behind with 2.0.0 already
> published, and 8 agent packs still serving prompts that named non-existent tools.
>
> Check it before and after a deploy:
>
> ```bash
> node scripts/check-pack-pin-drift.mjs           # reads the live pins via gcloud
> node scripts/check-pack-pin-drift.mjs --pins "core.openwop.ai@1.3.2,…"
> ```
>
> It exits 1 when the repo vendors something NEWER than production runs (unshipped
> work) and warns — without failing — when production is ahead (the repo is stale;
> `sync-packs.sh` fixes that). It is deliberately NOT a CI gate: the pin list lives
> in the Cloud Run service config, not in this repo, so an offline check cannot see
> it.

```bash
# From a CLEAN checkout of origin/main — never the shared working tree,
# which may carry another session's uncommitted work into the build
# context. (e.g. `git worktree add --detach /tmp/owp-deploy origin/main`)

# Bake the commit into the IMAGE. Do NOT skip this: the --update-env-vars stamp
# below is deploy CONFIG, and a bare redeploy PRESERVES the previous deploy's
# value — so an env-only stamp can report the wrong SHA with `stamped: true`.
#
# Skipping it is NOT fail-safe in a REUSED deploy checkout (e.g. /tmp/owp-deploy):
# the output is gitignored, so a leftover stamp from the last deploy persists and
# gets baked in. Run preflight (below) — Gate 4 fails on a stamp that is absent
# or != HEAD, which is the only thing that catches that.
node scripts/write-build-commit.mjs

gcloud run deploy openwop-app-backend \
  --source . \
  --region us-central1 \
  --project openwop-dev \
  --update-env-vars "OPENWOP_BUILD_COMMIT=$(git rev-parse HEAD),OPENWOP_BUILD_DEPLOYED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  --quiet
```

> **`OPENWOP_BUILD_META_DIR`** overrides where the backend looks for the baked
> stamp. It exists as a test seam and as an escape hatch for a layout the
> resolver does not anticipate — it is NOT part of normal operation, and pointing
> it at the wrong directory silently changes reported provenance. Leave it unset.
>
> **Reading provenance honestly.** `/api/readiness` reports `build.commitSource`
> alongside `build.commit`. `image` means the SHA travelled with the artifact and
> describes the running code. **`env` means it is a deploy-time CLAIM** that a bare
> redeploy may have carried over from the PREVIOUS deploy — that is exactly what
> happened on 2026-08-10, when a revision ran `e65ff6888` and reported `43b539ed2`
> with `stamped: true`. `stamped` only answers "is there a commit at all?"; it has
> never answered "does it describe this code". Trust `commitSource: image`, or run
> `scripts/verify-deploy.sh`, which compares the value against your HEAD.

> **Easiest path (ADR 0530):** `scripts/deploy.sh` does all of this in the right
> order — preflight → backend → frontend → verify — and computes the commit stamp
> so it cannot be forgotten. Copy `scripts/deploy.env.example` to
> `scripts/deploy.env` (gitignored) and fill in your topology first. Before you
> edit it, back it up OUTSIDE the checkout, for example
> `mkdir -p -m 700 ~/.config/openwop/deploy-env-backups && cp -p scripts/deploy.env
> ~/.config/openwop/deploy-env-backups/deploy.env.$(date -u +%Y%m%dT%H%M%SZ)` — never
> as `scripts/deploy.env.bak-*` (any `scripts/deploy.env.*` copy is gitignored, so
> it is invisible to `git status` and easy to leave behind). The raw
> recipe below stays supported; if you use it, run `scripts/preflight-deploy.sh`
> BEFORE the build and `scripts/verify-deploy.sh` after.
>
> **Say who is deploying.** Run it as `OPENWOP_DEPLOY_SESSION=<your session name>
> scripts/deploy.sh`. The label and the checkout's directory name are written
> to `build-meta/deployer.json`, which ships in the uploaded source **and the image** (readable by anyone with the build bucket, Artifact Registry or a container shell; the backend never serves it). The label must be a slug (`[A-Za-z0-9._-]{1,64}`); anything else is dropped.
> Every session deploys as the same account, so on 2026-09-29 two unannounced
> builds could be matched to a commit but not to a session; this file closes
> that gap. The label is optional: without it the stamp records the agent session id (`CLAUDE_CODE_SESSION_ID`), and only `deploy.sh` writes the file.

> **CORRECTED 2026-10-16 (ADR 0869 + ADR 0812 P4 slice 3) — the block below is
> history.** `deploy.sh` stopped running the in-process certify lane on
> 2026-10-10 (ADR 0869), and P4 slice 3 deleted the lane itself
> (`conformance/certify.ts`; `npm run test:conformance -- --certify` now exits 2
> with a pointer to `scripts/publish-evidence.sh`) together with the two routes
> that served its stamp (`/conformance/certification-bundle` and
> `/conformance/claims`). The only served evidence is the major-2 v3 cut from
> `scripts/publish-evidence.sh` (origin mode). `write-build-commit.mjs` still
> deletes any stale pair, so a long-lived checkout cannot carry one into an image.

> **The backend deploy now also CERTIFIES, and that adds ~10 minutes**
> (ADR 0550 P4). `scripts/deploy.sh` runs the full conformance lane in strict,
> no-quarantine mode and derives this build's public profile claims from the
> RFC 0148 §A ledger into `build-meta/certification-bundle.json` +
> `conformance-claims.json`, which the image serves and
> `capabilities.conformance.certificationBundleUrl` points at.
>
> Two things follow, and both are deliberate:
>
> - **`scripts/write-build-commit.mjs` DELETES any existing pair on every run.**
>   It cannot re-derive them (that needs a real suite run), and a leftover pair
>   in a long-lived deploy checkout would publish a *different commit's*
>   evidence as this build's — invisible to every other gate, because the commit
>   stamp would still match HEAD. Absent is honest (RFC 0089 §D: "Omitting it is
>   fully conformant"); stale is a false public claim.
> - **A failed certify lane REFUSES the deploy.** If you need to ship without
>   the claim, say so: `scripts/deploy.sh --skip-certify` leaves the pointer
>   ABSENT. There is no flag that ships a stale one.

> **Do not drop the `--update-env-vars` line** (ADR 0518). It is what lets
> `/readiness` report WHICH COMMIT is running, and it is the only reliable way to
> detect that someone else's deploy landed on top of yours. `--update-env-vars` has
> *merge* semantics, so it is safe here — unlike `--set-env-vars`, which would wipe
> the live config. Omit it and `scripts/verify-deploy.sh` fails with `UNSTAMPED`,
> deliberately: a verification that passes without evidence is worse than none.

This builds via Cloud Build and rolls a new revision with the new image
+ the *existing* 7 secrets, OIDC/KMS env, Cloud SQL attachment, resource
limits, and `--allow-unauthenticated` IAM all carried forward unchanged.

To **add or rotate** a single binding without disturbing the rest, use the
*merge* flags — `--update-secrets="VAR=secret:latest"` or
`--update-env-vars=...` — never the `--set-*` (full-replace) forms. This is
how `MINIMAX_API_KEY` and `OPENWOP_MESSAGING_BRIDGE_TOKEN` were added after
§14 without a full re-spec. (The §14 `--set-secrets` list is itself now a
partial snapshot — it predates those two bindings, so re-running §14
verbatim would also drop them.)

> **REQUIRED in production: `OPENWOP_BYOK_ENCRYPTION_KEY`.** A SEC-3 boot guard
> (`byok/encryption.ts`) **refuses to start** under `NODE_ENV=production` if no
> stable BYOK local-AES master key is configured — it will not auto-generate a
> throwaway disk key. The managed-provider bootstrap (encrypting `MINIMAX_API_KEY`
> at rest) needs this key, so a deploy **boot-fails** without it:
> `fatal startup error … BYOK local-AES master key is not configured in production`
> → the revision never serves traffic (prod stays on the prior revision). Note
> this is **separate from `OPENWOP_BYOK_KMS_KEY`**, which only covers signed-in
> (`user:*`) tenant secrets — it does not satisfy this local-AES path. The key
> lives in the `openwop-byok-encryption-key` Secret Manager secret (a 64-hex /
> 32-byte value, `openssl rand -hex 32`); it is now bound on the service. If a
> future deploy ever drops it, re-add with the merge flag:
> `--update-secrets OPENWOP_BYOK_ENCRYPTION_KEY=openwop-byok-encryption-key:latest`.

After any deploy, confirm the binding set survived and the managed tier is
healthy:

```bash
gcloud run services describe openwop-app-backend --region=us-central1 \
  --format='value(spec.template.spec.containers[0].env)' | tr ';' '\n' | grep -i secret
curl -s https://app.openwop.dev/api/readiness   # {"status":"ready",...} — 503 if a managed key is unconfigured
```

> **Post-deploy certification evidence (WHD-18 / ADR 0735).** This service runs
> in ORIGIN mode (`OPENWOP_CERT_BUNDLE_ORIGIN` on the service), so after every
> backend deploy the RFC 0089 §D pointer is **absent** until the signed
> post-deploy bundle for the NEW commit is published. `verify-deploy.sh` reports
> that as `PENDING` (honest, not a failure) and reads the mode from the live
> service itself, so a `deploy.env` without the line no longer produces false
> `MISSING`/`STALE` reds. To publish in the same run, use
> `scripts/deploy.sh --publish-evidence`: it runs `scripts/publish-evidence.sh`
> (a ~10-minute load test against the live service) only after a **verified**
> backend deploy. Otherwise run `scripts/publish-evidence.sh` yourself when the
> deploy settles. If the suite REFUSES its own bundle (an emitter defect), the
> rejected bytes are kept under `~/.cache/openwop-app/rejected-evidence/`
> (`OPENWOP_REJECTED_EVIDENCE_DIR`) for the upstream report. They are not a
> certification artifact.
>
> **One cut at a time.** Two cuts against the same host at once contaminate
> each other: each is a single-worker load test, and the last upload wins the
> bucket. On 2026-09-28 two sessions did exactly this and published disturbed
> bundles for c3d06c29. `publish-evidence.sh` now takes
> `<ORIGIN>/.cut-lock.json` atomically before its first request to the host,
> and releases that same generation on exit. A held lock refuses the cut and
> names its holder. A lock older than its 2 h `expiresAt` is taken over.
> `--break-lock` is for a holder you have confirmed is dead.

### Verifying live agent dispatch (real model completion)

`POST /host/openwop-app/agents/{agentId}/dispatch` with `{"live": true}` runs a
manifest agent's turn through the real provider pipeline. The caller must be
signed in and hold `runs:create` in the workspace; an API key that
declares scopes needs that one and `workspace:write`. By default it routes
to the **managed tier** (no per-tenant BYOK needed), so a real completion
requires the managed key to be configured:

- **Managed tier:** set `MINIMAX_API_KEY` (the `openwop-free` tier is
  MiniMax-backed by default) and restart; `/api/readiness` turns green. Then a
  `live` dispatch produces a real completion.
  **Choosing the free tier's provider (ADR 0990).** A superadmin picks the
  provider (`minimax`, `anthropic`, `openai` or `google`) and model at
  **Settings → AI & automation → Free tier** (`/free-tier-settings`). It takes
  effect within ~15 s on every instance, with no redeploy, and a **Send a test
  message** button checks a candidate before saving. Keys are never typed on
  that page: add each provider's key in the **Secrets Vault**
  (`/access?tab=connections`, **Host-global** scope) as `free-tier:<provider>`
  (for example `free-tier:anthropic`). That requires `OPENWOP_BYOK_EPHEMERAL=false`,
  like the Stripe key. The env keys (`MINIMAX_API_KEY`, `ANTHROPIC_API_KEY`,
  `OPENAI_API_KEY`, `GOOGLE_API_KEY`) still work as the fallback; the Vault key
  wins when both are set. A provider with no key cannot be selected.

  With no saved setting, env decides: `OPENWOP_MANAGED_PROVIDER` (default
  `minimax`) plus `<PROVIDER>_MODEL` (`MINIMAX_MODEL` default `MiniMax-M3`,
  `ANTHROPIC_MODEL` default `claude-sonnet-5-5`, `OPENAI_MODEL` default
  `gpt-5.6-terra`, `GOOGLE_MODEL` default `gemini-3.8-flash`). Each provider
  reads only its own key, so a switch before its key is set reads as
  `managed_unavailable` and never sends another provider's key. An unsupported
  value, in env or in the setting, leaves the tier unavailable rather than
  falling back to MiniMax. Other providers cost more per token than MiniMax-M3:
  set the page's per-person daily allowance, and revisit
  `OPENWOP_MANAGED_GLOBAL_DAILY_TOKEN_CAP`, when you switch. Managed SPEECH stays
  MiniMax-only and always uses the MiniMax key, whichever provider serves chat.
- **BYOK:** issue a tenant secret for a real provider (anthropic / openai /
  google) and dispatch with `{"live": true, "provider": "<id>", "model": "<id>"}`
  (the resolver honors an explicit pin; `callAI` is the provider gate).

Two automated checks back this:

- **In-sandbox, no key** — `test/agent-dispatch-live-real.test.ts` exercises the
  full `callAI → dispatchStructured` pipeline (structured-output validation, §F
  escalation, usage emission, SR-1) through the keyless `mock` provider. Runs in
  CI.
- **Real provider, opt-in** — `test/agent-dispatch-live-managed.test.ts` is
  skipped unless `OPENWOP_VERIFY_LIVE=1`; with `MINIMAX_API_KEY` set it confirms
  an actual managed-tier completion. Never runs in CI.

```bash
MINIMAX_API_KEY=... OPENWOP_VERIFY_LIVE=1 \
  npx vitest run test/agent-dispatch-live-managed.test.ts
```

### Feature toggle: warm-instance posture

By default the deploy above uses `min-instances=0` (Cloud Run evicts
the container after ~15 min of no traffic). That's the cheapest
posture (~$0/mo idle) but introduces the cold-start UX the AI chat
surface mitigates with its "Waking up the server…" card.

To eliminate cold starts entirely — at a cost of ~$30-40/month for
a single always-warm `cpu=1, memory=512Mi` instance — flip the
posture **without redeploying** by running this one-liner against
the existing service:

```bash
gcloud run services update openwop-app-backend \
  --region=us-central1 \
  --min-instances=1 \
  --no-cpu-throttling
```

`--no-cpu-throttling` is what makes `min-instances=1` actually
keep the container warm; without it, the idle instance gets CPU
throttled to ~5% and the *first* request still pays a partial
warmup cost.

**Throttling costs more than a cold start — it starves DETACHED WORK.**
This section used to describe `cpu-throttling` purely as a latency
posture, and that omission has already cost one outage. With
throttling on, anything the process does *after* flushing a response
runs at ~5% CPU: a fire-and-forget `.then`, a `setImmediate`
dispatch, a background refresh. In #3056 a detached SPA-shell refresh
never completed over **16+ minutes despite active traffic**, and
because the promise never settled it never rejected either — so
nothing was logged and a latch it held was never released. `/` served
a pruned bundle until the instances were replaced.

The app's canonical run dispatch is the same shape
(`setImmediate(() => executeRun(...))` — `host/runDispatch.ts:105`,
`routes/runs.ts:1193`, `host/triggerIngestionService.ts:556` and two
more), so this posture is worth understanding before changing it.
`--no-cpu-throttling` removes the hazard as a side effect of removing
cold starts. Rules for writing such code — clear-on-settle, a time
bound, or finish it in-request — are in ARCHITECTURE.md's "Work that
OUTLIVES the thing that started it" seam row, enforced by
`backend/typescript/test/detached-latch-tripwire.test.ts`.

To revert to the cost-saving posture later:

```bash
gcloud run services update openwop-app-backend \
  --region=us-central1 \
  --min-instances=0 \
  --cpu-throttling
```

The FE's cold-start UX gracefully handles both postures — it
adapts based on `lastSuccessAt` in localStorage rather than
hard-coding cold-start assumptions. So you can flip the toggle
either way without coordinating a FE redeploy.

### Insights Suite — Workday connector (stage before enabling in prod)

The **Insights & Drafting Suite** (toggle `insights-suite`, ADR 0082) drives two of its
three workflows off a `core.workday.query` connector node. That node and the `workday`
builtin provider ship with **mock-broker tests only** — there is no automated coverage of a
real Workday tenant, so **the first production deploy is the first real exercise** of the
integration-system-user (ISU) auth + per-tenant URL construction (`{instance}.workday.com/{tenant}`).

Before flipping the `insights-suite` toggle ON for a real tenant:

1. Stand up a Workday **sandbox** tenant + API Client (ISU) and mint a refresh token (the
   unattended/scheduled path rides a refreshable OAuth connection; interactive chat runs use
   OAuth2 PKCE).
2. Create the connection and run the `anniversary-draft` / `talent-prep` workflows once
   against the sandbox; confirm the `core.workday.query` node returns rows (not a 401/URL error).
3. Only then enable the toggle in production.

The suite is **OFF by default**, so a deploy that skips this is safe — the connector simply
isn't reached until an operator opts a tenant in. See ADR 0082 § "Live-creds caveat".

### Optional: stream origin for non-browser clients — ADR 0761

The Firebase `/api` rewrite buffers event streams entirely (measured: 0 bytes in
25 s). The SPA bypasses it with `VITE_OPENWOP_SSE_BASE_URL`; for every other
client (the CLI's `runs watch`, `chat`, `notifications stream`) advertise the
Cloud Run origin under `extensions["openwop-app.host"].streamBase`:

```
gcloud run services update openwop-app-backend \
  --update-env-vars OPENWOP_STREAM_BASE_URL=https://openwop-app-backend-89896419173.us-central1.run.app \
  --region us-central1 --project openwop-dev
```

`https:` only, no credentials/query/fragment; an invalid value is dropped with a
`stream_base_ignored` warning and nothing is advertised. Merge-style
(`--update-env-vars`), never `--set-*`.

### Optional: MCP and A2A servers — ADR 1045

Both servers are **off by default** in code. On `app.openwop.dev` both are ON
(measured 2026-11-03: `OPENWOP_A2A_SERVER_ENABLED`, `OPENWOP_A2A_DURABLE_TASKS` and
`OPENWOP_MCP_SERVER_ENABLED` are set on the service, not in `deploy.env`, so read
the live service, not this file). Changing either flag is the operator's decision
(ADR 1041), not part of any deploy. The auth review (every
method's auth, tenant source, authorization predicate, rate limit and audit) is
the D6 table in `docs/adr/1045-mcp-a2a-server-hardening.md`. Both servers
refuse unauthenticated and anonymous callers unless `anonymousActor` is
advertised (`OPENWOP_ANON_ACTOR_ENABLED`), and bind the tenant from the
authenticated principal.

| Server | Flag | What it turns on |
|---|---|---|
| MCP | `OPENWOP_MCP_SERVER_ENABLED=true` | `POST /host/openwop-app/mcp` and the `host.mcp` advertisement |
| MCP | `OPENWOP_MCP_PUBLIC_URL=<https direct service URL>` (optional) | the endpoint the "AI clients" page tells users to paste; without it the URL is derived from the request |
| MCP | `OPENWOP_MCP_PRINCIPAL_REQS_PER_MIN` (default 60, `0` off) | per-principal budget on run-starting MCP methods |
| A2A | `OPENWOP_A2A_SERVER_ENABLED=true` | `POST /host/openwop-app/a2a` and `/.well-known/agent-card.json` (the client and the `host.a2a` advertisement are always on) |
| A2A | `OPENWOP_A2A_DURABLE_TASKS=true` (optional) | durable tasks (RFC 0100) **and** the `pushNotifications` card claim |
| A2A | `OPENWOP_A2A_STREAMING=true` (optional) | the `streaming` card claim and the streaming methods |
| A2A | `OPENWOP_A2A_WORKFLOW_ID` (optional, default `openwop-app.approval-gate`) | the one workflow an A2A 1.0 `SendMessage` starts |
| A2A | `OPENWOP_A2A_PRINCIPAL_REQS_PER_MIN` (default 60, `0` off) | per-principal budget on `message/send` / `SendMessage` / `SendStreamingMessage` |

`OPENWOP_A2A_DURABLE_TASKS` is on in production while push does not yet meet
RFC 0214 (the delivered push carries no destination credential and does not
refuse a redirect). That is an open item in ADR 1045. Do not turn it on for a new
deployment until it closes.

Set flags with `scripts/update-env.sh KEY=VALUE` (it verifies the new revision
and shifts traffic to it by name), never a bare `gcloud run services update`.
After the new revision serves:

```
scripts/verify-deploy.sh                                  # the commit stamp, both halves
node scripts/check-wire-claims.mjs https://app.openwop.dev   # A2A advertised ⇒ the card is served, 1.0 shape, header-less = 0.3
curl -sS -o /dev/null -w '%{http_code}\n' -X POST https://app.openwop.dev/api/host/openwop-app/mcp \
  -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"ping"}'   # MUST be 401 (no credential)
curl -sS -o /dev/null -w '%{http_code}\n' -X POST https://app.openwop.dev/api/host/openwop-app/a2a \
  -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"agent/getCard"}'  # MUST be 401
```

`check-wire-claims.mjs` takes a base URL and fetches the live document; it has
no offline mode. Then run a certify cut against the target so the
`mcp-current-auth-boundary` and A2A tenant legs are measured on the deployed
service, not on a checkout.

### Optional: media → text for RAG (OCR + transcription) — ADR 0108/0110/0111

KB ingest can turn **images** (OCR) and **audio** (transcription) into searchable RAG text —
for manual uploads AND drive-synced files (knowledge-sync, ADR 0107). It's **OFF by default**
(it bills provider tokens), gated by two env vars. Enable WITHOUT a rebuild (incremental
update preserves all other config):

```
gcloud run services update openwop-app-backend \
  --update-env-vars OPENWOP_KB_OCR_ENABLED=true,OPENWOP_KB_TRANSCRIBE_ENABLED=true \
  --region us-central1 --project openwop-dev
```

- **Needs a multimodal model.** The managed reference target is **MiniMax (text-only)**, so
  media routes to the tenant's **Default AI provider** — a BYOK binding `{provider, model,
  credentialRef}` set on the SPA's **`/keys` page** ("Default AI provider for media"). Use a
  vision/audio-capable model — **`gemini-3.1-flash-lite`** is the recommended Gemini default
  (audio needs Google; Anthropic/OpenAI are vision-only). Without a capable provider, media
  ingest returns an honest `422` (text/PDF/Office ingest is unaffected).
- **Cost is governed** — audio pre-flights the per-org `mediaBudget('stt')` byte budget; a
  per-sync-source "include media" toggle bounds drive-sync blast (`PATCH …/knowledge-sync/:id`).
- **Long audio** (> ~15 MiB) auto-uploads via the Gemini File API; manual upload caps at
  200 MiB, drive-sync the same. Synced content is fenced **untrusted**.

### Optional: localized public content (`capabilities.i18n` / `capabilities.content`) — RFC 0103 / ADR 0064

The anonymous `/content/pages/:slug` delivery negotiates its locale over **host env**
(the operator honesty gate — `capabilities.i18n` + `capabilities.content` are advertised
at `/.well-known/openwop` ONLY when more than one locale is configured; unset ⇒ no advert,
byte-identical to a non-localized deploy). Per-ORG authoring locales are separate (the CMS
"Content languages" panel, `cms-localization` toggle). Enable WITHOUT a rebuild
(incremental update preserves all other config):

```
gcloud run services update openwop-app-backend \
  --update-env-vars '^|^OPENWOP_I18N_LOCALES=en,es,pt-BR,fr|OPENWOP_I18N_DEFAULT_LOCALE=en' \
  --region us-central1 --project openwop-dev
```

> **CORRECTED 2026-09-24 (ADR 0748).** This block used to read
> `--update-env-vars OPENWOP_I18N_LOCALES=en,es,pt-BR,OPENWOP_I18N_DEFAULT_LOCALE=en`.
> gcloud splits `--update-env-vars` on commas, so that form is not one value —
> it is a malformed list (`es` and `pt-BR` parse as keys with no `=`). The
> `^|^` prefix switches the delimiter to `|` so the commas stay inside the value.
> The live value when this was written was `en,es,pt-BR,fr` (`gcloud run services
> describe`), i.e. someone had already worked around it by hand.
>
> **DO NOT add `es-419` (or any tag with a numeric or script subtag) to this list while
> the Firebase Hosting door fronts `/api` (CORRECTED 2026-09-26, ADR 0748).** Firebase
> Hosting rewrites `Accept-Language` before Cloud Run sees it. MEASURED: `Accept-Language:
> es-419` via `app.openwop.dev/api` gets `Content-Language: es`, while the same request
> straight to the `*.run.app` origin gets `es-419`. So no client of the public door can
> negotiate the tag, and advertising it there is a claim the door cannot honour. The
> host code is correct; the witness lives on the origin-direct lanes (ADR 0748
> § "Correction (2026-09-26b)"). The path back is a protocol origin that does not
> rewrite headers (a Cloud Run domain mapping / LB), not this list.
>
> *(Superseded paragraph, kept for the trail:)* **`es-419` (RFC 0206, ADR 0748)** is the case-canonical extended tag that makes the
> v2 row `openwop.requirement.0206.delivery-extended-locale` executable: the v2
> `content` record then advertises a locale outside RFC 0103's `ll(-RR)` subset,
> and the §D admin ops (`POST /content/pages`, `PUT …/sections/{id}`) author for it.
> Error envelopes negotiated to `es-419` are answered from the `es` catalog with
> `Content-Language: es` (the column actually used). Keep `es` in the list: an
> `es-MX` reader negotiates to the first-declared Spanish tag.

Verify: `curl -H 'Accept-Language: pt-BR' https://app.openwop.dev/api/content/pages/home -i`
→ `Content-Language: pt-BR` (falls back to the default locale for unsupported tags), and
`/.well-known/openwop` lists `capabilities.i18n`. With `OpenWOP-Version: 2`, discovery
carries top-level `i18n` and `content` records (without `es-419` on this deployment; see above).
An AUTHENTICATED `GET /content/pages/:slug` reads the caller's own workspace, not the
system site (`localized-content.md` §F; ADR 0748).

### Optional: email — Postmark for transactional mail, Amazon SES for campaigns (ADR 0994)

Each workspace connects its own email accounts; the host only decides which one
each kind of email prefers. Sign-in, verification and password-reset emails come
from Firebase Auth and are not affected.

1. **Host preference** (incremental, keeps every other binding):
   ```
   scripts/update-env.sh OPENWOP_EMAIL_TRANSACTIONAL_PROVIDER=postmark OPENWOP_EMAIL_MARKETING_PROVIDER=smtp
   ```
   It is an order, not a pin: a workspace with only one account connected uses it
   for both. `OPENWOP_POSTMARK_BROADCAST_STREAM` (default `broadcast`) names the
   Postmark stream campaign mail goes on when Postmark sends it.
2. **Connections**, in the workspace (`/access?tab=connections`, Workspace pill,
   **Shared with → Whole workspace (automated sends)**). Only a workspace-default
   row is found by a send with no acting user (approval notices, scheduled
   campaigns); an **Organization** row is used only when a person's action sends:
   - **Postmark**: the server API token. Campaign and other non-transactional
     mail goes on the server's **Broadcast** stream with ID `broadcast`
     (`OPENWOP_POSTMARK_BROADCAST_STREAM` names a different one). **Upgrade
     note:** before this change every Postmark send used `outbound`; a server
     with no such Broadcast stream now refuses that mail with
     `email_stream_missing`. Create the stream in Postmark (Servers → your
     server → Message Streams → Create stream → Broadcasts) before deploying.
   - **SMTP** for SES: `host` `email-smtp.<region>.amazonaws.com`, `port` 587,
     `secure` false (STARTTLS), and the SES **SMTP** credentials (not the AWS
     access key). SES must be out of its sandbox for the sending identity.
3. **Bounce and complaint webhooks**, per org (`POST …/orgs/:orgId/webhook-configs`,
   `webhooks:manage`); each returns an `ingestPath`:
   - Postmark: `provider: postmark`, secret `user:pass`; set the same Basic auth
     on the Postmark webhook for Bounce and Spam Complaint, on both streams.
   - SES: create an SNS topic, point the SES identity's (or configuration set's)
     Bounce, Complaint and Delivery notifications at it, then create the config
     with `provider: ses` and the **topic ARN** as the secret. Subscribe
     `https://<public host><ingestPath>` (HTTPS) to the topic; the host
     confirms the subscription itself once the signature and topic check out.
4. **Check**: `GET …/orgs/:orgId/provider-status` shows `routing.transactional`
   and `routing.marketing`, the provider each kind of email would use.

## 7. Firebase Hosting + custom domain

```bash
# Create the new hosting site + bind the `app` target
firebase hosting:sites:create app-openwop-dev --project openwop-dev
firebase target:apply hosting app app-openwop-dev --project openwop-dev

# Build the SPA. The production env vars (VITE_OPENWOP_BASE_URL=/api,
# VITE_OPENWOP_AUTH_MODE=cookie) live in `.env.production` at the
# frontend root and Vite auto-loads them. `vite.config.ts` asserts
# baseUrl is non-default in production mode, so a missing `.env.production`
# aborts the build instead of silently shipping the dev fallback.
#
# The in-app Network inspector's full-capture opt-in (VITE_ENABLE_NETWORK_RECORDER=1)
# now lives in `.env.production` — this command needs NO inline override.
# It used to live only on this line, and a deploy that forgot it silently shipped
# the panel in liveness-only mode ("0 calls"): that regressed 2026-07-14 and
# AGAIN 2026-07-15, so the flag moved into the showcase's own config where it
# cannot be forgotten. It is adopter-safe there because build-whitelabel-zip.sh
# strips every real `.env*` from the bundle; `check-network-recorder-posture.mjs`
# (in the build chain) pins that strip, the showcase opt-in, and the adopter
# template's silence together.
( cd frontend/react && npm run build )

# Deploy
firebase deploy --only hosting:app --project openwop-dev

# Attach custom domain via REST API (gcloud doesn't have a Firebase
# Hosting custom-domains command in 510)
TOKEN=$(gcloud auth print-access-token)
curl -X POST -H "Authorization: Bearer $TOKEN" -H "x-goog-user-project: openwop-dev" \
  -H "content-type: application/json" \
  "https://firebasehosting.googleapis.com/v1beta1/projects/openwop-dev/sites/app-openwop-dev/customDomains?customDomainId=app.openwop.dev" \
  -d '{}'

# The response contains DNS records you need to add at GoDaddy.
# Verify ownership TXT + the CNAME / _acme-challenge TXT propagate:
dig +short app.openwop.dev CNAME
dig +short TXT _acme-challenge.app.openwop.dev

# Re-poll status (`cert.state` → `CERT_ACTIVE` when Let's Encrypt finishes):
curl -s -H "Authorization: Bearer $TOKEN" -H "x-goog-user-project: openwop-dev" \
  "https://firebasehosting.googleapis.com/v1beta1/projects/openwop-dev/sites/app-openwop-dev/customDomains/app.openwop.dev" | jq '{hostState, ownershipState, "cert.state": .cert.state}'
```

## 8. Firebase Hosting → Cloud Run invoker grant

The Firebase Hosting service agent (auto-provisioned on first deploy)
needs `run.invoker` on the backend service. The agent doesn't always
exist at deploy time — grant the `firebase-adminsdk` SA as a fallback
that Firebase Hosting uses for `run:` rewrites:

```bash
gcloud run services add-iam-policy-binding openwop-app-backend \
  --region=us-central1 \
  --member="serviceAccount:firebase-adminsdk-fbsvc@openwop-dev.iam.gserviceaccount.com" \
  --role="roles/run.invoker"
```

## 9. Cloud Scheduler — daily cleanup cron

```bash
ADMIN_TOKEN=$(gcloud secrets versions access latest --secret=openwop-admin-token)
gcloud scheduler jobs create http openwop-app-daily-cleanup \
  --location=us-central1 \
  --schedule="0 3 * * *" --time-zone="UTC" \
  --uri="https://app.openwop.dev/api/host/openwop-app/admin/cleanup" \
  --http-method=POST \
  --headers="Authorization=Bearer ${ADMIN_TOKEN}" \
  --description="Daily wipe of expired anon-session BYOK secrets + tenant trackers" \
  --attempt-deadline=60s --max-retry-attempts=3

# Test-fire (optional)
gcloud scheduler jobs run openwop-app-daily-cleanup --location=us-central1
```

## 10. Smoke

```bash
bash DEPLOY-SMOKE.md  # the seven-step sequence
# Or run the curl commands from that file inline.
```

## Phase 3 — Signed-in tier (Firebase Auth + Cloud SQL + KMS)

Phase 3 layers persistent storage on top of the anon cookie tier. Anonymous
visitors keep working exactly as before; signed-in users (Google or
GitHub via Firebase Auth) get persistent runs + workflows + BYOK secrets,
KMS-encrypted at rest.

### 11. Cloud SQL Postgres

```bash
# ADR 1201 — pick the recovery tier first (deploy/RESTORE.md). It decides the
# flags below, and the SAME tier goes on the service as OPENWOP_RECOVERY_TIER.
#
# small-team: zero extra spend. One zone, 7 daily backups, deletion protection.
# Up to a day of writes can be lost; a zone outage means restoring elsewhere.
gcloud sql instances create openwop-app-pg \
  --database-version=POSTGRES_15 \
  --tier=db-custom-1-3840 \
  --region=us-central1 \
  --storage-type=SSD \
  --storage-size=10 \
  --backup-start-time=04:00 \
  --retained-backups-count=7 \
  --availability-type=ZONAL \
  --deletion-protection
# Add --enable-point-in-time-recovery --retained-transaction-log-days=7 for a
# 5-minute RPO (log storage only), and set OPENWOP_RECOVERY_PITR=true.

# production: regional HA (about 2x the instance), PITR, 30 backups.
gcloud sql instances create openwop-app-pg \
  --database-version=POSTGRES_15 \
  --tier=db-custom-1-3840 \
  --region=us-central1 \
  --storage-type=SSD \
  --storage-size=10 \
  --backup-start-time=04:00 \
  --retained-backups-count=30 \
  --enable-point-in-time-recovery \
  --retained-transaction-log-days=7 \
  --availability-type=REGIONAL \
  --deletion-protection

# Then declare it on the service (merge flag, never --set-env-vars):
#   scripts/update-env.sh OPENWOP_RECOVERY_TIER=small-team    # or production
#
# CORRECTED 2026-11-26 (data review, DG-ARCH-2): this command used to end
# `--availability-type=ZONAL` with no point-in-time recovery, presented as THE
# setting. ADR 1201 (2026-11-30) keeps ZONAL as the small-team tier, by the
# user's decision, but now names it and its limits instead of leaving them
# implicit. `db-f1-micro` supports neither REGIONAL nor this app's connection
# budget; use a dedicated-core tier.
# An EXISTING instance moves to production with:
#   gcloud sql instances patch openwop-app-pg --enable-point-in-time-recovery --retained-transaction-log-days=7
#   gcloud sql instances patch openwop-app-pg --availability-type=REGIONAL --retained-backups-count=30
#   gcloud sql instances patch openwop-app-pg --deletion-protection
# Each patch can restart the instance once. Rehearse a restore afterwards with
# scripts/restore-drill.sh --tier <tier> (deploy/RESTORE.md).

# Create the application database + user.
gcloud sql databases create openwop --instance=openwop-app-pg
gcloud sql users create openwop_app --instance=openwop-app-pg \
  --password="$(openssl rand -base64 32 | tr -d '+/=')"

# Connection string lives in Secret Manager.
DB_PASSWORD=$(gcloud sql users list --instance=openwop-app-pg \
  --filter='name:openwop_app' --format='value(name)')  # placeholder; copy from the create command output
INSTANCE_CONN=$(gcloud sql instances describe openwop-app-pg \
  --format='value(connectionName)')
DSN="postgresql://openwop_app:${DB_PASSWORD}@/openwop?host=/cloudsql/${INSTANCE_CONN}"
printf '%s' "$DSN" | gcloud secrets create openwop-storage-dsn --data-file=-
```

### 11b. Tenant isolation shadow (optional, off by default — ADR 1185 ISO-6)

Log-only. Nothing is blocked and no query result changes. Both layers report on
**Settings → Data health** → *Tenant isolation shadow* (`rls-shadow`) and log
`rls_shadow_violation` (`layer: app` or `layer: db`; table, statement shape or
transaction site, counts; no row data).

| Var | Value | Effect |
|---|---|---|
| `OPENWOP_TENANT_SHADOW` | `log` | App layer: each query result returned to a tenant's request is checked for another tenant's rows (Postgres and SQLite). |
| `OPENWOP_PG_RLS` | `shadow` | Database layer: on `runs`, `dispatch_outbox`, `idempotent_response`, `workspace_files`, `chat_sessions`, `ENABLE` + `FORCE ROW LEVEL SECURITY` and one permissive policy `openwop_shadow` that admits every row and `RAISE WARNING`s on a mismatch (at most 10 per transaction). `off` (the default) removes the policy, the flags and the two `openwop_rls_shadow_*` functions at the next boot. **Accepted values: unset, empty, `off`, `shadow`, `rehearse`, `enforce`** (case-insensitive; the last two are the enforcement steps below and refuse to boot with `OPENWOP_DB_TENANT_CONTEXT=off`). Anything else **refuses to boot** with `pg_rls_mode_refused`, a typo such as `shadw` included: check the value before you roll it out. `off` never removes an ENFORCING policy on its own (see Roll back below). |
| `OPENWOP_PG_RLS_TABLES` | `runs,chat_sessions` | Narrows the database layer. **Set and empty** removes it from every table: the rollback lever, no deploy. Only tables of the groups in `OPENWOP_PG_RLS_GROUPS` are accepted. |
| `OPENWOP_PG_RLS_GROUPS` | `1,2` | The rollout groups that get a policy. Unset means `1` (the five tables above). `2` adds `events`, `interrupts`, `invocation_log`, `invocation_claim`, `webhooks`, `webhook_deliveries` and `audit_log` (ADR 1185 group 2). The list must include 1; any other group is refused at boot. Setting it back to `1` removes group 2's policies at the next boot. Group 2 is shadow and rehearsal only: `enforce` refuses its tables, and Data Health shows them as not eligible. |

### Tenant isolation enforcement (ADR 1185, correction 2026-12-03)

Opt-in per install, Postgres only. An install that sets nothing keeps today's
behaviour. The steps, and what each one costs:

| Step | Set | What happens |
|---|---|---|
| 1. Rehearse | `OPENWOP_PG_RLS=rehearse` | The same shadow policies as `shadow`. In addition, every storage call on those tables sends its tenant (or its named host reason) with each statement, in its own short transaction: up to three more round trips per statement on those five tables. Nothing is refused. Every call enforcement WOULD refuse is counted and logged as `rls_enforce_would_refuse`. |
| 2. Read | **Settings → Data health** → *Tenant isolation enforcement* | Per table: ready, or blocked and why. A table is ready after `OPENWOP_PG_RLS_CENSUS_MIN_HOURS` (default 4, floor 1) of rehearsal with no would-be refusal, with real traffic seen (`OPENWOP_PG_RLS_CENSUS_MIN_COVERAGE_PCT`, default 25% of the table's storage methods), and still reporting: the last flush under an hour old (`census-stale` otherwise; each instance flushes at boot, every five minutes, and within ten seconds of a new kind of would-be refusal). After a rollback the window starts again at the rollback (`census-escaped`). A build whose CI replay has not covered every storage method on a table reports `replay-uncovered` for it on every install. The page reads what the DATABASE enforces, and says `mixed` when this instance's mode disagrees with it. |
| 3. Enforce | `OPENWOP_PG_RLS=enforce` (optionally `OPENWOP_PG_RLS_ENFORCE_TABLES=runs,…` to go table by table) | At boot each ready table's policy is swapped for the enforcing one in one transaction (the same 2 s lock bound as above). A table that is not ready stays rehearsed and is reported `blocked`; nothing is enforced on an unread or failing gate. Enforced: a statement sees only its own tenant's rows, and a storage call with no tenant is refused before it reaches the database (a 500, logged as `tenant_scope_refused`). |
| Roll back | `OPENWOP_PG_RLS_ESCAPE=1` (the ONLY rollback lever) | At the next boot the enforcing policy is swapped back (one transaction per table), and the time is recorded in `__app_meta` (`rls-enforce-state:v1`): the gate then needs a whole fresh rehearsal window after it before that table can be enforced again. **`OPENWOP_PG_RLS=rehearse` / `shadow` / `off`, or a table left out of `OPENWOP_PG_RLS_ENFORCE_TABLES`, does NOT roll back**: enforcement is one decision for the whole database, so such a boot (a superseded revision, an operator script) keeps the policy, binds the table from the catalog and logs `pg_rls_enforce_kept`. Use `scripts/update-env.sh`, never a bare `gcloud run services update`. |
| Knobs | `OPENWOP_PG_RLS_CENSUS_ACK_BEFORE=<ISO time>` | The operator has read every DATABASE-shadow finding (`db-cross-tenant`, `db-null-row`) up to this past time and judged it expected (typically a request naming another tenant's id that its route then refused). Those findings stop holding a table back. A call with no scope or the wrong tenant argument can never be acknowledged. A time in the future acknowledges nothing. |
| | `OPENWOP_PG_RLS_ANNOUNCE_WAIT_MS` (default 5000) | Before it enforces a table, the instance announces it to every instance on the `openwop_host_ext` channel and waits this long, so the others bind the table (send a scope, refuse a call without one) before the policy exists. An instance that missed the announcement learns it at its next catalog read, at most 60 s later. Each Postgres instance holds that channel's LISTEN connection from its pool. |

- **Roll every instance to `rehearse` before any instance goes to `enforce`.**
  An instance that runs `off` or `shadow` sends no tenant with its autocommit
  statements, so against an enforced table it reads nothing. The gate makes a
  direct `off` → `enforce` impossible on a fresh install (no census), but a
  superseded revision that is still alive (CLAUDE.md, ADR 0802) must already be
  on `rehearse` or later when the new one enforces.
- **Backups.** With a table enforced, `pg_dump --enable-row-security` succeeds
  and dumps NO rows of it. Add `PGOPTIONS='-c app.tenant_bypass=on'`
  (`scripts/restore-drill.sh` does). Cloud SQL's managed export is unverified
  (ADR 1185 Q6): run a restore drill, with row counts, after enforcing.
- **Exactly one database login.** The host scope under enforcement is the
  transaction-local setting `app.tenant_bypass`, not a database role (ADR 1185
  D2 and its 2026-12-03 ruling). Any role that can reach these tables can set
  it, so marker-based enforcement supports exactly ONE login: the app's. The
  gate refuses a table while another role (or `PUBLIC`) holds privileges on it
  (`other-login-has-access`), and Data Health turns attention if one appears
  after. A second login (a reporting user, a BI tool) needs ADR 1185 ISO-5b's
  separate host login first.
- **No default marker.** Never set `app.tenant_bypass` at the database, role or
  connection level (`ALTER DATABASE … SET`, `ALTER ROLE … SET`, `PGOPTIONS` or
  `options` in `OPENWOP_STORAGE_DSN`): every statement without a tenant would
  then see every row. The gate refuses (`marker-ambient`) and Data Health turns
  attention. Operator tools that need it (`scripts/restore-drill.sh`,
  `scripts/era2-vendor-type-census.mjs`) set it for their own session only.
- **What it does not cover.** Only the five group-1 tables. Enforcement turns an
  app bug (a missing filter, another tenant's id) into an empty result or an
  error. It is not a defence against arbitrary SQL or a compromised request
  path (ADR 1185, ruling of 2026-12-03). SQLite has no row-level security.

Operator notes:

- **Turn it on in a quiet window.** Each table change takes an ACCESS EXCLUSIVE
  lock. The boot reconciler waits at most 2 s per table (`lock_timeout`), never
  blocks boot, marks a busy table *pending* (`pg_rls_shadow_pending`) and
  retries every 3 minutes. **While a try waits, it queues every other query on
  that table behind it**, so a busy table can stall its reads and writes for up
  to 2 s on each try (every 3 minutes) until one succeeds. A boot with the env
  unchanged issues no DDL.
- **The login must own the tables** (it does when it ran the migrations).
  Otherwise the change fails with SQLSTATE `42501` (`pg_rls_shadow_failed`,
  Data health `failed`). A failed change is **not** retried: fix it and restart.
- The functions are granted `EXECUTE` to `PUBLIC` in the transaction that
  creates them, so a role that does not own the tables can still read them.
- The database `WARNING` (`rls_shadow_violation table=… kind=… op=… row_tenant=…
  ctx_tenant=…`) carries an 8-hex md5 prefix of each tenant id, never the id.
- The counts on Data health are **per instance**, since it started; they are
  not persisted. Compare the database layer with the app layer before relying
  on either: a policy is evaluated on every row a scan visits, so a filter the
  planner cannot push below it (`LIKE`, jsonb operators) can count rows the
  query then discards and never returns.
- **A superuser or `BYPASSRLS` login sees nothing**: policies never apply to
  it. Data health then reports `not-observable`; see *Database isolation
  posture* first.
- **`FORCE` breaks a plain `pg_dump` for the table owner, in shadow mode too.**
  `pg_dump` turns row security off and then refuses any table whose policies
  apply to it ("query would be affected by row-level security policy for table
  "runs""). Add **`--enable-row-security`** to every logical backup;
  `scripts/restore-drill.sh` does. Under shadow an unscoped session sees every
  row, so the dump is whole. (Under a future `enforce`, a dump must run as a
  role whose policies admit every row, or it is silently partial: ADR 1185
  ISO-8.) Cloud SQL's managed export runs as `cloudsqlsuperuser`, which is not
  a true superuser: whether it is affected is **not verified** (ADR 1185 Q6),
  so run `scripts/restore-drill.sh` after enabling shadow.
- A shadowed table's scans run in the leader process, never in a parallel
  worker (the warning function is `PARALLEL RESTRICTED`). Index paths are
  unchanged for every statement shape the app issues on these tables
  (`test/adr1185-rls-shadow-postgres-live.test.ts`).

### 11c. Run-child foreign keys (on by default — ADR 1222 D3/D4)

A run's child rows (interrupts, annotations, envelope correlations, the agent
activity index, the effect escape ledger) now refuse a write for a run that
does not exist, instead of writing an orphan. Nothing existing is deleted or
checked: on Postgres each of those five tables gets a foreign key to `runs`
added `NOT VALID` (new rows only, no table scan) by a boot reconciler that
never holds boot. It takes each table's lock for milliseconds under a 2 s
timeout and retries every 3 minutes if the lock is busy (logged
`pg_run_child_fk_pending`). SQLite checks the run row in the same transaction
instead (no foreign key). Validating the existing rows is a later, separate
step (ADR 1222 P8).

| Var | Value | Effect |
|---|---|---|
| `OPENWOP_PG_RUN_CHILD_FK` | `cold` (default) | The five low-write tables above carry the key (Postgres) or the append check (SQLite). |
| | `all` | Adds `events`, `invocation_log` and `invocation_claim`. Not the default until the write-path bench (ADR 1222 P4) passes. |
| | `off` | Drops the keys at the next boot (metadata only, no row touched) and turns the SQLite check off: the rollback lever. |

Any other value **refuses to boot** (`run_child_fk_mode_refused`). Settings →
Data health → *Run history integrity* shows the nightly count of rows whose run
is gone and whether the keys are on.

### 12. KMS key for BYOK envelope encryption

```bash
gcloud kms keyrings create openwop-byok --location=us-central1
gcloud kms keys create dek-wrap \
  --keyring=openwop-byok --location=us-central1 \
  --purpose=encryption \
  --rotation-period=90d \
  --next-rotation-time="$(date -u -v+90d '+%Y-%m-%dT%H:%M:%SZ')"

# Grant the Cloud Run runtime SA encrypt/decrypt on the key.
RUNTIME_SA=$(gcloud run services describe openwop-app-backend \
  --region=us-central1 --format='value(spec.template.spec.serviceAccountName)')
gcloud kms keys add-iam-policy-binding dek-wrap \
  --keyring=openwop-byok --location=us-central1 \
  --member="serviceAccount:${RUNTIME_SA}" \
  --role=roles/cloudkms.cryptoKeyEncrypterDecrypter
```

#### Rotating the BYOK KMS key (runbook, plan SEC-4)

This covers the KMS key in `OPENWOP_BYOK_KMS_KEY`. The local master key
(`OPENWOP_BYOK_ENCRYPTION_KEY`) rotates differently, with a re-wrap job: see
its row in the env table above and ADR 1183.

**What the key protects.** Every value below is sealed the same way
(`backend/typescript/src/byok/kmsEncryption.ts`): a fresh data key per value,
AES-256-GCM, and the data key wrapped by the KMS key. The stored record is
`{ v: 3, iv, ct, tag, wrappedDek, kmsKeyName }`.

- signed-in tenants' BYOK secrets, including Connections OAuth tokens
  (`byok_secrets` rows of `user:` / `ws:` tenants);
- webhook signing secrets (`wsec:kms:v1:` values, on the subscription and on
  each queued delivery);
- A2A push credentials and the conversation-tools approval ledger's sealed
  inputs.

**Three facts from the code decide the procedure.**

1. **Decrypt always uses the key configured now.** The app sends the wrapped
   data key to the key named in `OPENWOP_BYOK_KMS_KEY` at the time of the
   read. It never reads the stored `kmsKeyName` to choose a key; that field is
   for auditing only.
2. **Nothing re-wraps KMS records.** There is no KMS counterpart of the local
   key's re-wrap job. A value is wrapped again only when it is written again
   (a secret saved, a token refreshed, a webhook secret rotated).
3. **A failed decrypt reads as "not set".** A tenant secret that does not
   decrypt logs `failed to KMS-decrypt tenant secret` and resolves to null, so
   the feature behaves as if the credential was never saved. Decrypted values
   are cached in process for 5 minutes, so a break can take up to 5 minutes,
   or a restart, to show.

So: **rotate key versions inside the same key, never switch to a different
key, and never disable or destroy an old version.** Pointing
`OPENWOP_BYOK_KMS_KEY` at another key (another key ring, project, account,
vault or cloud) makes every existing value unreadable, and destroying a
version permanently loses every value wrapped by it. Neither is recoverable
from a database backup, which holds only the wrapped data keys.

**Google Cloud KMS** (the key created in step 12). Cloud KMS records which
version wrapped each ciphertext and decrypts with that version, so a new
primary version is transparent to the app. No deploy and no env change:
`OPENWOP_BYOK_KMS_KEY` names the key, not a version.

```bash
# 1. Current primary version and the automatic schedule (step 12 sets 90 days).
gcloud kms keys describe dek-wrap \
  --keyring=openwop-byok --location=us-central1 \
  --format='yaml(primary.name,rotationPeriod,nextRotationTime)'

# 2. Rotate now (otherwise the schedule does it). New wraps use the new version.
gcloud kms keys versions create \
  --key=dek-wrap --keyring=openwop-byok --location=us-central1 --primary

# 3. Every older version must stay ENABLED.
gcloud kms keys versions list \
  --key=dek-wrap --keyring=openwop-byok --location=us-central1
```

**AWS KMS** (`aws-kms:` keys). Use automatic rotation on the same key
(`aws kms enable-key-rotation --key-id <key-id>`); AWS keeps the earlier key
material, so existing values still decrypt. Do not re-point an alias that
`OPENWOP_BYOK_KMS_KEY` names at a different key, and do not schedule the key
for deletion.

**Azure Key Vault** (`azure-keyvault:` keys). The app wraps and unwraps with
the key URL as configured. Pin a version in that URL
(`…/keys/<key>/<version>`) and do not point it at a new version: the data
keys already stored were wrapped by the old one, and nothing re-wraps them.
With a URL that has no version, the client may resolve the newest version, so
a rotation policy on the key can make stored values unreadable. Treat in-place
rotation on Azure as unsupported until a KMS re-wrap job exists.
Also verify, as Azure behaviour this app does not control: if a rotation
policy sets an expiry on key versions, the pinned version should stop
accepting `wrapKey` once it expires while `unwrapKey` keeps working. Every new
secret write would then fail while reads still succeed. Check the version's
expiry (`az keyvault key show --id <versioned key URL>`, `attributes.expires`)
and keep it unset or well in the future.

**Check after any rotation (every cloud):**

1. Save a test secret through the app as a signed-in user and use it once
   (for example a provider key followed by one chat turn). That proves the
   new version wraps and unwraps.
2. After at least 5 minutes, or after a new revision starts, confirm that
   tenant BYOK secrets still decrypt:
   ```bash
   gcloud logging read 'resource.type="cloud_run_revision"
     AND resource.labels.service_name="openwop-app-backend"
     AND (jsonPayload.msg="failed to KMS-decrypt tenant secret"
       OR jsonPayload.msg="kms_transient_unavailable"
       OR jsonPayload.msg:"BYOK KMS backend cannot load")' \
     --project=openwop-dev --freshness=1h --limit=20
   ```
   An empty result is the pass. A `failed to KMS-decrypt` line names the
   tenant and credential ref (never the value). **This query covers BYOK
   tenant secrets (and Connections tokens) only.** The other KMS consumers do
   not log that line; check each one as follows:

   | Sealed value | What a decrypt failure does | Check |
   |---|---|---|
   | Outbound webhook signing secrets (`host/webhookDeliveryWorker.ts`) | The delivery attempt fails, logs `webhook_signing_failed` (with `errorClass`), backs off and eventually dead-letters | No `jsonPayload.msg="webhook_signing_failed"` lines, and webhook deliveries are still arriving signed at a subscriber |
   | Inbound trigger signing secrets (`host/triggerIngestionService.ts` `loadIngestSecret`) | The signed-ingest request throws; there is no dedicated log line | Send one signed test post to a trigger subscription and confirm it is accepted |
   | App-builder GitHub sync webhook secret (`features/app-builder/syncWebhook.ts`) | The inbound sync webhook throws before verifying; no dedicated log line | Redeliver a push from the repository's webhook settings and confirm it is acknowledged |
   | A2A push credentials (`host/a2aTaskStore.ts`) | The push is skipped and logs `a2a_push_delivery_failed`; the task's state is unaffected | No new `jsonPayload.msg="a2a_push_delivery_failed"` lines whose `reason` is an error class name (such as `Error`; a refused delivery logs its own reason instead) after the rotation |
   | Conversation-tools approval ledger sealed inputs (`host/conversationTools/approvalLedger.ts` `openSealedInput`) | Silent: the approved call is not run automatically, and the model has to repeat it | Approve one tool call in chat and confirm it runs without the model asking again |
3. To see which key names have wrapped tenant secrets (read-only):
   ```sql
   SELECT encrypted_record::jsonb->>'kmsKeyName' AS kms_key, count(*)
   FROM byok_secrets
   WHERE encrypted_record LIKE '%"wrappedDek"%'
   GROUP BY 1;
   ```
   Every row should name the key in `OPENWOP_BYOK_KMS_KEY`. On AWS and Azure
   the stored name is that value **without** its `aws-kms:` /
   `azure-keyvault:` prefix (`kmsBackends.ts` strips it before building the
   client, and the client reports the stripped id). A row under any other
   name was wrapped by a key this deploy no longer decrypts with (fact 1). It covers `byok_secrets` only, not the webhook, A2A or approval
   stores.

Not yet covered: the restore drill (`scripts/restore-drill.sh`) does not run a
rotation. Running this runbook once against a restored copy is the drill half
of plan SEC-4, and needs production KMS access.

### 13. Firebase Auth — providers + OAuth client redirect URIs

In the Firebase console (`https://console.firebase.google.com/project/openwop-dev/authentication`):
1. Authentication → Sign-in method → enable Google + GitHub providers.
2. Authentication → Settings → Authorized domains: confirm `app.openwop.dev`
   is listed AND `localhost` is listed (the latter auto-added; needed if you
   want to test sign-in via `npm run dev`).
3. Firebase web app must exist BEFORE you can fetch its config in step 15.
   Create it once:
   ```bash
   firebase apps:create WEB "app.openwop.dev" --project=openwop-dev
   ```

The OIDC issuer for Firebase ID tokens is:
- Issuer: `https://securetoken.google.com/openwop-dev`
- Audience: `openwop-dev` (the project id)
- JWKS: `https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com`

**OAuth client redirect URIs (mandatory manual step):** Firebase Auth's
**Authorized domains** list controls which *origins* can initiate sign-in. The
**redirect URIs** for the underlying OAuth clients are a separate concept that
Firebase only auto-syncs for the default `*.firebaseapp.com` domain. For a
custom domain you must add it manually:

- **Google** — `https://console.cloud.google.com/apis/credentials?project=openwop-dev`.
  Open the "Web client (auto created by Google Service)" entry. Add to
  **Authorized JavaScript origins**: `https://app.openwop.dev`. Add to
  **Authorized redirect URIs**: `https://app.openwop.dev/__/auth/handler`.
  Without this Google rejects sign-in with `Error 400: redirect_uri_mismatch`.
- **GitHub** — `https://github.com/settings/developers` → your "openwop-dev"
  OAuth app. Add `https://app.openwop.dev/__/auth/handler` to the
  **Authorization callback URL** list. (GitHub allows only ONE callback URL
  per app; if you want both the default and custom domains to work, either
  pick one OR create a second GitHub OAuth app.)

Changes propagate near-instantly; Google docs claim up to a few hours.

### 14. Re-deploy Cloud Run with Phase 3 env

The default `--update-env-vars` separator is `,`, but the JWKS URL contains
literal `@` and commas in some hosts, so we use the `^|^` custom-separator
form. If a previous deploy set `OPENWOP_STORAGE_DSN` as a plain env var, it
must be removed first — Cloud Run refuses to swap "plain env" → "secret env"
under the same name.

```bash
# One-time cleanup if step 6 left OPENWOP_STORAGE_DSN as a plain env var.
gcloud run services update openwop-app-backend \
  --region=us-central1 --remove-env-vars=OPENWOP_STORAGE_DSN

# Re-build the image from source so the bundle has the P3 code (Postgres
# adapter, OIDC verifier, KMS bootstrap). `--source` triggers Cloud Build.
gcloud run deploy openwop-app-backend \
  --source . \
  --region us-central1 --allow-unauthenticated \
  --memory=512Mi --cpu=1 --concurrency=80 --max-instances=5 \
  --port=8080 --timeout=300 \
  --env-vars-file=/tmp/openwop-p3-env.yaml \
  --set-secrets='OPENWOP_SESSION_SECRET=openwop-session-secret:latest,OPENWOP_ADMIN_TOKEN=openwop-admin-token:latest,OPENWOP_STORAGE_DSN=openwop-storage-dsn:latest,OPENWOP_VAPID_PUBLIC_KEY=openwop-vapid-public-key:latest,OPENWOP_VAPID_PRIVATE_KEY=openwop-vapid-private-key:latest' \
  --add-cloudsql-instances=openwop-dev:us-central1:openwop-app-pg
```

**Web Push (PR #174)** binds two additional secrets:
`OPENWOP_VAPID_PUBLIC_KEY` + `OPENWOP_VAPID_PRIVATE_KEY`. Generate the
keypair once at bootstrap with `npx web-push generate-vapid-keys
--json`, then load each value into Secret Manager as in §5. Absent
env vars → push fanout no-ops gracefully (the FE just hides the
"Enable background push" affordance via the `/config` endpoint).

Where `/tmp/openwop-p3-env.yaml` contains:

```yaml
NODE_ENV: production
OPENWOP_BYOK_EPHEMERAL: "true"
OPENWOP_COOKIE_SECURE: "true"
OPENWOP_STRICT_REGISTRY: "true"
OPENWOP_API_KEYS: ""
OPENWOP_INSTALL_PACKS: "core.openwop.ai@1.1.1,…"
OPENWOP_OIDC_ISSUER: "https://securetoken.google.com/openwop-dev"
OPENWOP_OIDC_AUDIENCE: "openwop-dev"
OPENWOP_OIDC_JWKS_URL: "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com"
OPENWOP_BYOK_KMS_KEY: "projects/openwop-dev/locations/us-central1/keyRings/openwop-byok/cryptoKeys/dek-wrap"
```

**Install command**: both Docker stages use **`npm ci`**, never `npm install`
(#2680). `npm ci` installs the lockfile verbatim; `npm install` RE-RESOLVES, and
npm 11.5–11.x prunes the transitive deps of an `optionalDependency` — which
silently ships an Azure Key Vault KMS backend that cannot load. Measured in the
image, same lockfile: npm 10.9.8 → 466 pkgs and `@azure/identity` loads; 11.6.2 →
464 pkgs and `ERR_MODULE_NOT_FOUND`; 12.0.2 → fixed. Self-hosters get the tracked
`package-lock.json` in the bundle and should use `npm ci` too — that is the path
`scripts/check-whitelabel-build.sh` smoke-tests. A local `npm install` on an
affected npm additionally rewrites the lockfile with the pruned resolution; never
commit that churn.

**Gotcha**: the bundled image's `package.json` must declare every runtime
dependency the bundled code imports. Esbuild bundles with `--packages=external`
+ the runtime stage does `npm ci --omit=dev`, so transitive-only deps
disappear at runtime. After P3 landed, the missing one was `ajv` (used by
`src/host/mcpServerRouter.ts` but only present transitively via
`@openwop/openwop-conformance` dev-dep). Add `ajv` to `dependencies` in
`backend/typescript/package.json` if you see
`Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'ajv'` in revision logs.

### 15. Frontend Firebase config + Hosting headers

Fetch the web-app config (step 13 must have created the WEB app first):

```bash
# Find the appId
APP_ID=$(firebase apps:list --project=openwop-dev | awk '/WEB/ {print $4}')
firebase apps:sdkconfig WEB "$APP_ID" --project=openwop-dev
```

Copy `apiKey`, `authDomain`, `projectId` into
`frontend/react/.env.production`.

**Critical**: `VITE_FIREBASE_AUTH_DOMAIN` must be the SAME custom domain that
serves the SPA (`app.openwop.dev`), NOT the default `*.firebaseapp.com`.
It is also what lets the app CSP's `frame-src` stay at `'self'` plus two Google
hosts: ADR 1021 removed the `https://*.firebaseapp.com` wildcard, so a deploy
whose auth domain IS the default must list that exact origin in `frame-src`
(`npm run build` fails otherwise, via `frontend/react/scripts/check-auth-frame-src.mjs`).
`frame-src` also admits `https://www.youtube-nocookie.com` (the CMS YouTube films,
ADR 1243 D1). A deploy that sets `OPENWOP_CMS_EMBED_ORIGINS` (the CMS `embed` section,
ADR 1243 D3) must add the same origins to `frame-src`, and keep the two in step.
**Post-deploy, after any change to the app CSP:** do a real Google sign-in on
the deployed site (app.openwop.dev for the demo); a headless check cannot drive
the OAuth popup (`check-csp-runtime.mjs` says the same).
Reason: redirect-based sign-in persists in-flight auth state into the
auth-domain origin's storage. If `authDomain ≠ SPA origin`, the embedded
auth iframe on the SPA is third-party and modern browsers (Safari ITP / Brave
Shields / Firefox TCP) partition its storage → `getRedirectResult` returns
null and sign-in is silently dropped. Firebase Hosting auto-proxies
`/__/auth/*` on custom domains, so this just works once you point authDomain
at the custom domain. See commit `e785890` for the full root-cause analysis.

`firebase.json` Hosting headers (`/index.html` MUST have `Cache-Control:
no-cache, no-store, must-revalidate` AND `Cross-Origin-Opener-Policy:
same-origin-allow-popups` on the SAME source rule — Firebase Hosting only
applies headers from the LAST-matching source per request, so two separate
rules covering the same path will lose one):

```json
{
  "source": "**/!(*.@(js|css|svg|png|jpg|jpeg|webp|avif|ico|woff|woff2|map|mp4|webm|vtt|m4a|mp3))",
  "headers": [
    { "key": "Cache-Control", "value": "no-cache, no-store, must-revalidate" },
    { "key": "Cross-Origin-Opener-Policy", "value": "same-origin-allow-popups" }
  ]
}
```

Without the no-cache directive, Firebase Hosting caches `index.html` for ~1
hour, so newly-deployed bundles aren't picked up until the cache expires.

Keep media (`mp4|webm|vtt|m4a|mp3`) OUT of that rule. Files served `no-store`
ignore `Range` (200, no `Content-Range`), so a video can't seek: the scrubber
snaps back (measured on myndhyve.ai, 2026-11-03). Media gets its own rule,
`**/*.@(mp4|webm|vtt|m4a|mp3)` with `Cache-Control: public, max-age=3600` and
`nosniff`; no `immutable`, since media is replaced in place under the same name.
`frontend/react/src/__tests__/hosting-media-range.test.ts` holds this.

### 16. Smoke the Phase 3 surface

```bash
# Anon-tier still works (no auth).
curl -i -X POST https://app.openwop.dev/api/runs \
  -H 'content-type: application/json' \
  -d '{"workflowId":"openwop-app.uppercase","tenantId":"","inputs":{"text":"hi"}}'

# Sign in via the SPA, copy the ID token from devtools, then:
curl -i https://app.openwop.dev/api/runs \
  -H "authorization: Bearer <ID_TOKEN>"

# BYOK secret set as signed-in user
curl -i -X POST https://app.openwop.dev/api/host/openwop-app/byok/secrets \
  -H "authorization: Bearer <ID_TOKEN>" \
  -H 'content-type: application/json' \
  -d '{"credentialRef":"TEST_KEY","value":"sk-test"}'
```

## Phase 3 production-rollout gotchas (post-mortem)

Every item below was a real bug we hit during the initial app.openwop.dev
deploy. Documented here so the next bootstrap doesn't have to repeat the
debug cycle.

- **Session cookie name must be `__session`.** Firebase Hosting strips every
  cookie *except* `__session` from requests it forwards to Cloud Run, so
  any other name is silently dropped on every API call. The backend reads
  the cookie name from `OPENWOP_SESSION_COOKIE_NAME` (default `__session`).
  Behind a reverse proxy that doesn't strip cookies, you can override.

- **Redirect-based sign-in beats popup-based** for any auth flow that runs
  in a browser with strict COOP defaults. `signInWithPopup`'s polling of
  `window.closed` triggers `Cross-Origin-Opener-Policy would block` warnings
  on every poll, persistent through the auth flow. The redirect flow has no
  popup and no warnings. The trade-off is two full page reloads for the
  link-account flow (Google rejected + Google signed in to complete the
  link).

- **`Cross-Origin-Opener-Policy: same-origin-allow-popups`** belongs on
  every Hosting response, but `same-origin` (the browser default for
  documents without an explicit header) blocks popup auth. The redirect
  flow doesn't strictly need this; we set it anyway as defense in depth
  for adopters who fork the SPA and revert to popups.

- **`authDomain` MUST be the SPA's custom domain.** See step 15 above.
  Without this, `getRedirectResult` returns null after a successful OAuth
  round-trip because the auth state was persisted into the default-domain
  origin's partitioned third-party storage.

- **Modal portal**: any modal whose JSX lives inside a `position: sticky`
  + `backdrop-filter` ancestor must portal out to `document.body` via
  `createPortal`. Both properties create stacking contexts that cap the
  modal's z-index. The `<SignInButton>` modal originally rendered behind
  `<main>` because the `<header>` had both. Fix: portal both the sign-in
  and delete-account modals out.

- **Rules of Hooks**: any `useEffect` after a conditional return is a
  ticking time bomb that detonates on the first render where the
  conditional flips. `InMemoryHostBanner` had `if (user) return null;` BEFORE
  a `useEffect` and crashed the whole SPA the moment a user signed in.
  Eslint-plugin-react-hooks catches this if enabled; we don't ship a
  lint config in this repo yet so use it locally
  (`npx eslint --plugin react-hooks ...`) before sharing screenshots.

- **Local dev points at prod by default.** `frontend/
  react/vite.config.ts` proxies `/api/**` to `https://app.openwop.dev` so
  `npm run dev` in the frontend dir works end-to-end against the deployed
  backend without spinning up a local Postgres / KMS / Firebase Auth. The
  proxy rewrites the `__session` cookie's Domain to `localhost` so cookies
  travel. Override with `OPENWOP_DEV_PROXY_TARGET=http://localhost:8080`
  to point at a locally-running backend.

## Configuring provider OAuth clients (Connections)

The Connections catalog (`Admin → Access → Connections`) renders a **Connect**
button per OAuth provider (Google Workspace, Microsoft Graph, Slack, Dropbox,
Box, …), but each button stays disabled — with a "not configured" hint — until
this host has that provider's **OAuth client credentials** (ADR 0024 § host-managed
OAuth client config). Wiring one provider takes ~10 minutes; nothing here needs a
redeploy.

### 0. One-time: the TWO base URLs (already set on the demo host)

Firebase Hosting routes **only `/api/**`** to Cloud Run, so the redirect URI the
provider calls back MUST carry the `/api` prefix. Without this env the redirect
URI resolves to the bare app origin and every provider redirect 404s **after** a
successful consent — the host never sees the error. And after the callback
stores the tokens, the browser is sent back to the SPA at
`OPENWOP_PUBLIC_BASE_URL` — when THAT is unset the redirect falls back to the
request origin (the `*.run.app` backend), landing the user on a JSON
`not_found` page even though the connection saved (hit live on the demo host
2026-07-02). Set both:

```bash
gcloud run services update openwop-app-backend \
  --update-env-vars OPENWOP_OAUTH_CALLBACK_BASE_URL=https://app.openwop.dev/api,OPENWOP_PUBLIC_BASE_URL=https://app.openwop.dev \
  --region us-central1 --project openwop-dev
```

(Set on the demo host 2026-07-02 — callback base revision `00367-8q4`, public
base revision `00373-szn`. Self-hosters whose backend shares the SPA origin can
omit both — resolution falls back to the request origin, which is then correct.
Pinned by `backend/typescript/test/oauth-callback-base.unit.test.ts`.)

Every provider registration below uses the same redirect URI shape. Register
**both** forms. The host sends the first (the `/v1` callback, which it still
forwards, ADR 0806) until `OPENWOP_OAUTH_REDIRECT_UNVERSIONED=true` is set, and
the second after:

```text
https://app.openwop.dev/api/v1/host/openwop-app/connections/<provider-id>/callback
https://app.openwop.dev/api/host/openwop-app/connections/<provider-id>/callback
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
3. Set `OPENWOP_OAUTH_REDIRECT_UNVERSIONED=true` (`scripts/update-env.sh`, never
   `--set-env-vars`; or upgrade to the release that makes it the default), then connect each provider once end to end.
4. Wait at least 10 minutes (a pending consent replays the URI it started with),
   then remove the `/v1` URI.

A provider that accepts only **one** redirect URI (GitHub OAuth App, and likely
Workday, NetSuite and Zoom's redirect URL; confirm in the console) cannot hold
both. Swap it to the next URI immediately before step 3; a consent started in the
last 10 minutes fails once with `redirect_uri_mismatch`. **Do not** register a
common-parent callback (e.g. GitHub's `…/connections/` prefix match) to cover
both: it widens a redirect match that must stay exact.

On this host (MEASURED 2026-11-29, ADR 1194) only `google` and `gmail` have real
clients, both in the Google Cloud console, which accepts several URIs.

### 1. Create the OAuth app at the provider (console-only, not scriptable)

**Google (`provider id: google`)** — Cloud Console → *APIs & Services*:
1. *OAuth consent screen* — direct link:
   `https://console.cloud.google.com/auth/overview/create?project=openwop-dev`
   — External, app name "OpenWOP", authorized domain `openwop.dev`. Publish
   (or add testers while in Testing).
2. Enable the APIs the scopes touch: Drive, Calendar, Gmail.
3. *Credentials → Create credentials → OAuth client ID → Web application*;
   authorized redirect URI = the shape above with `<provider-id>` = `google`.
4. Default (read) scopes requested at connect time: `drive.readonly`,
   `calendar.readonly`, `gmail.readonly`; write scopes (`gmail.send`,
   `calendar.events`) are a **separate re-consent** the user triggers later
   ("Grant write") — list them all on the consent screen.

**Microsoft (`provider id: microsoft-graph`)** — Entra admin center → *App
registrations → New registration*: single-tenant or multi-tenant per your
audience; Web platform redirect URI = the shape above with `microsoft-graph`;
*Certificates & secrets → New client secret*. Grant **delegated** Graph
permissions matching the manifest's scope groups: `Mail.ReadWrite` (Outlook
drafts — deliberately never `Mail.Send`) + `offline_access` (the default
consent), plus `Files.Read` and `Sites.Read.All` for the OneDrive/SharePoint
read groups. Note this builtin is the *narrow* mail-drafts + files connector;
broader Microsoft 365 reach (Teams, Calendar) is the separate
`core.openwop.connections.microsoft365` **connection pack** (operator-installed
via `OPENWOP_INSTALL_PACKS`), whose provider id — and env key, if you use the
env fallback — is `microsoft365`.

**Slack / Dropbox / Box / Zoom** — same pattern; the scope strings each
manifest requests live in
`backend/typescript/src/features/connections/providerRegistry.ts`
(`defaultScopes` = the initial read consent).

### 2. Store the client on the host (primary path: superadmin UI, no redeploy)

Admin → Access → Connections → **OAuth clients** panel (superadmin only): pick
the provider, paste client id + secret, save. The secret is sealed with the
BYOK envelope (AES-256-GCM) at rest and is never returned by any read surface.
The provider's Connect button lights up immediately (`oauthConfigured: true` in
the catalog).

Fallback (env, requires a config update): `OPENWOP_OAUTH_<KEY>_CLIENT_ID` /
`OPENWOP_OAUTH_<KEY>_CLIENT_SECRET`, where `<KEY>` is the provider id
uppercased with non-alphanumerics → `_` (`google` → `GOOGLE`,
`microsoft-graph` → `MICROSOFT_GRAPH`). Prefer `--update-secrets` bindings over
plaintext env; **never** `--set-env-vars`/`--set-secrets` (wipes the live
binding set — see the §14 warning). The UI-stored client wins over env when
both exist; configure exactly one path per provider.

### Related: Microsoft SIGN-IN (identity, not connections)

The auth modal's "Continue with Microsoft" button is separate from the
Graph *connection* above — it is Firebase Auth identity, gated on a build
flag so hosts without an Entra app never render a dead sign-in path.
Full steps (also in README § "Microsoft sign-in"):

1. Firebase console → *Authentication → Sign-in method → Add new provider →
   **Microsoft*** → Enable. Copy the callback URL Firebase displays
   (`https://<project>.firebaseapp.com/__/auth/handler`); keep the tab open.
   > **CSP (ADR 1021):** the app `frame-src` in `firebase.json` has no
   > `https://*.firebaseapp.com` wildcard (it admitted every Firebase project). If
   > your auth domain is the default `<project>.firebaseapp.com`, add that EXACT
   > origin to `frame-src`, never a wildcard; a custom auth domain on this
   > Hosting site is covered by `'self'`. `npm run build` enforces both
   > (`frontend/react/scripts/check-auth-frame-src.mjs`).
2. [Entra admin center](https://entra.microsoft.com) → *App registrations →
   New registration*: pick the supported account types ("any organizational
   directory + personal Microsoft accounts" for the broadest sign-in) and add
   a **Web** redirect URI = the Firebase callback URL.
3. Copy the **Application (client) ID**; *Certificates & secrets → New client
   secret* → copy the secret **Value** (shown once).
4. Paste both into the Firebase Microsoft provider dialog → Save.
5. Build the SPA with `VITE_AUTH_MICROSOFT=true` (e.g. in
   `frontend/react/.env.production`) and redeploy hosting
   (`firebase deploy --only hosting:app`). Verify: the sign-in modal shows
   "Continue with Microsoft" and a round-trip lands signed in.

### 3. Verify

1. Catalog: `Connect <provider>` is enabled on `/connections` (the
   "not configured" hint disappears).
2. Complete a real consent round-trip; the row appears with status `active`.
3. Click **Test** on the row (the `/test` health probe) → green.
4. `DEPLOY-SMOKE.md` § OAuth connect covers the same steps against prod.

## Healthy deploys and automatic migrations (ADR 1169)

ADR 1169 F5 and F6 let `scripts/deploy.sh` run unattended: a deploy watches its
own canary and rolls itself back, and a release that adds database migrations
runs them only after three guardrails hold. Both are **on by default**. The
user's own manual deploys may opt out by name: `--no-canary` (no canary window,
and automatic rollback back to ADR 1198's opt-in) and
`--no-migration-guard` (new migrations run at boot with no verified backup and no
rehearsal; deploy.sh says so loudly).

**One rollback path (reconciled with ADR 1198, 2026-12-02).** Every automatic
rollback goes through `scripts/lib/deploy-rollback.sh` (`rollback_run`), whether a
verify, the browser smoke or the canary failed. The canary only judges.
`OPENWOP_DEPLOY_AUTO_ROLLBACK` is the one switch: **unset means `1` whenever the
canary runs** (a backend deploy without `--no-canary`), and `0` otherwise; an
explicit value wins, and `=0` leaves the canary reporting a breach without
undoing anything. With it on, a deploy that cannot be undone or judged (split or
tagged traffic, an unreadable Hosting channel, no runnable browser) is refused
before anything ships (ADR 1198 D3).

### The order deploy.sh now runs in (backend half)

1. **Rollback target.** Before anything is built, deploy.sh reads the ONE untagged
   revision serving now and the commit stamped on it (`rollback_record`). With
   the canary on, a deploy that cannot name both is refused (`--no-canary` to
   deploy anyway). It is read again right before the build, and the deploy stops
   if it changed (the migration guard judged the first one).
2. **Migration guard** (`scripts/migration-guard.mjs preflight`), before the hour
   hold and the build. A refusal builds nothing and publishes a fix request.
3. Hour hold, cut lock and build (unchanged), then the Ready + commit check on the
   created revision (unchanged). If that revision never gets Ready **after
   migrations ran**, it is reported as a production migration failure (below).
4. **Deployer-role fence.** If `TRACEGATE_ROLE_EPOCH` is set (deploys started under
   `tracegate lease --class deploy --role deployer`, ADR 1166 D10), deploy.sh runs
   `tracegate role check deployer --epoch $TRACEGATE_ROLE_EPOCH` immediately before
   the shift and stops if it fails. `OPENWOP_DEPLOY_ROLE` names a per-repo role.
   If `tracegate` is not on PATH it WARNs and continues.
5. Traffic shifts to the new revision **by name** (unchanged; never `--to-latest`).
6. Frontend, then `verify-deploy.sh` and the browser smoke
   (`deploy_post_ship_gate`, ADR 1198). A failure rolls back.
7. **Canary window** (`deploy_canary_gate` → `scripts/deploy-canary.mjs watch`),
   then the bus `set-production`, then the optional `--retire-previous` (now after
   the canary, because the previous revision is the rollback target until then).

A rollback undoes both halves this run shipped, frontend first (an old SPA on a
new backend is the safe skew). **The backend is never rolled back across a
migration**: if the previous and new commits differ in any migration file
(`OPENWOP_ROLLBACK_MIGRATION_PATHS`), the backend stays on the new revision, the
frontend still rolls back, and the deploy exits 4 for a person.

### The canary (F5)

The new revision is compared against the **previous revision's own baseline**
over the same length of time **before** the shift. Metrics come from Cloud
Monitoring through `scripts/lib/cloud-monitoring.mjs` (one small module; the test
fake is `OPENWOP_CANARY_FAKE_METRICS=<file.json>`):

| Signal | Metric | Breach (defaults) |
|---|---|---|
| 5xx rate | `run.googleapis.com/request_count`, `response_code_class="5xx"` | rate > max(2 × baseline, 1%) — below 20 requests, 5 or more 5xx |
| error logs | `logging.googleapis.com/log_entry_count`, severity ERROR+ | per minute > max(2 × baseline, 1/min) |
| p95 latency | `run.googleapis.com/request_latencies` | > 1.5 × baseline **and** > 500 ms (judged from 5 min after the shift, on ≥ 100 requests that are not live streams; on 20–99, only a p95 > 2000 ms breaches and a slower-than-limit one prints a WARN note) |

Knobs (all optional, in `deploy.env` or the environment): `OPENWOP_CANARY_MIN`
(window, default 15), `OPENWOP_CANARY_POLL_S` (interim reads, 60),
`OPENWOP_CANARY_LAG_S` (metric ingestion wait after the window, 180),
`OPENWOP_CANARY_5XX_RATIO` / `_5XX_FLOOR` / `_5XX_ABS` / `_MIN_REQUESTS`,
`OPENWOP_CANARY_ERRLOG_RATIO` / `_ERRLOG_FLOOR_PER_MIN`, `OPENWOP_CANARY_P95_RATIO`
/ `_P95_FLOOR_MS` / `_P95_MIN_REQUESTS` / `_P95_MIN_MINUTES` / `_P95_SEVERE_MS`. Interim reads stop early on a breach with enough traffic; the
final read decides. **Unreadable metrics are not healthy**: they are a breach
rather than a guess.

On a breach (or a failed verify or smoke), `rollback_run` shifts 100% back to the
previous revision **by name**, confirms that revision serves 100%, is Ready and
carries the previous commit (and that `/api/readiness` reports it), re-smokes it,
announces it with `set-production`, records the deploy unhealthy in the deploy
ledger, publishes a bus note
`{"kind":"note","re":"fix-request <repo> deploy <sha>","prs":[…]}` listing the PRs
merged between the two commits, and exits 3. A rollback it cannot confirm, or one
refused by the migration rule, says so and exits 4: look at the service by hand.

A healthy canary appends a record to the **deploy ledger**
(`<git-common-dir>/deploy-ledger/<target>.jsonl`, or `OPENWOP_DEPLOY_LEDGER`) and
publishes a `deploy-healthy` bus event. The migration guard reads that ledger.

To read the four numbers for a revision by hand (read-only):
`node scripts/lib/cloud-monitoring.mjs stats <revision> <startEpochS> <endEpochS>`.

### The migration guard (F6)

When the deploy adds entries to the postgres `MIGRATIONS` map or `APP_MIGRATIONS`
(compared with the serving commit), the guard:

1. **Classifies** each entry. Postgres entries by static rules on their SQL
   (comments stripped): CREATE TABLE, nullable ADD COLUMN (or with a DEFAULT),
   CREATE INDEX (CONCURRENTLY; plain with a warning, its lock is bounded by the
   rehearsal budget), DROP NOT NULL, seed INSERTs, and an UPDATE that only
   backfills columns the same migration adds are **expand**. DROP, RENAME, ALTER
   … TYPE, SET NOT NULL, ADD COLUMN NOT NULL without a DEFAULT, ADD CONSTRAINT,
   CREATE UNIQUE INDEX, DELETE, TRUNCATE and any other UPDATE are **contract**.
   Both together are **mixed**; neither is **unknown**. A release in
   `releases.json` with `rollingSafe: false` makes its migrations contract. App
   migrations run over the Storage API, so no SQL rule applies: they declare
   `kind: 'expand' | 'contract'` (and `expands: 'pg:N'`). A postgres entry may
   declare `// migration-kind: expand` (for an unknown) or
   `// migration-kind: contract expands=pg:N`; a declaration can never call
   contract statements an expand. `node scripts/migration-guard.mjs classify
   --base <commit>` (or `--all`) prints the verdicts.
2. **Refuses** mixed (split it), unknown (declare it) and mismatched entries.
3. **Grants a contract** only when it names its expand and the deploy ledger shows
   that expand live in healthy deploys for `OPENWOP_CONTRACT_MIN_DAYS` (7) days
   with no unhealthy deploy since. No ledger record is unknown history: not granted.
   A Postgres contract that is not granted is **deferred**, not refused (ADR 1169
   F6, decision 2026-12-20): the guard's grant stops below it, `deploy.sh` stamps
   that grant on the new revision as `OPENWOP_PG_CONTRACT_GRANT=<n>`, and the boot
   runner stops before the contract. The next deploy reads the serving revision's
   grant, sees the contract as new again, and grants it once its expand has aged.
   So a release that carries an expand AND its contract (a fork syncing upstream)
   ships in two deploys of the same commit: the first runs the expand, the second
   (after the window) runs the contract. Still refused: a migration AFTER a
   deferred contract (it would not run, and the code may need it), and an app
   contract that has not aged (the app runner cannot defer). Unset or `all`
   applies every contract, which is what a deploy without the guard does.

   > **CORRECTED 2026-12-25 (ADR 1374):** the boot runner no longer stops at a
   > deferred contract. It **skips** it, runs every later step, and records the
   > skipped versions in `__schema_version.deferred_versions` (`version` is the
   > highest step that ran); the deploy that is granted the contract runs it once.
   > So a migration after a deferred contract is no longer refused. A later step
   > that must wait declares it on its kind line
   > (`// migration-kind: expand after=pg:61`) and is skipped with the contract.
   > The guard refuses an undeclared later step that names an SQL object the
   > deferred step names, or whose objects it cannot read: declare `after=` and it
   > waits instead. The state file adds `schemaBasePending` and `pending`, and
   > `deploy.sh` exports `OPENWOP_DEPLOY_PG_BASE_PENDING` for the ledger.
4. **Takes a backup** and verifies it: `OPENWOP_MIGRATION_BACKUP_CMD` (exit 0 and
   print the backup id as its last line), else `gcloud sql backups create
   --instance=$OPENWOP_DEPLOY_SQL_INSTANCE`, then `gcloud sql backups list` polled
   until that backup (matched by its description) is `SUCCESSFUL`. No verified
   backup, no migration.
5. **Rehearses**: `OPENWOP_MIGRATION_REHEARSAL_CMD` runs with `MIGRATION_BACKUP_ID`,
   `MIGRATION_SHA`, `MIGRATION_ROOT`, `MIGRATION_BUDGET_S`,
   `MIGRATION_CONTRACT_GRANT` (also as `OPENWOP_PG_CONTRACT_GRANT`: apply only what
   the boot will) and `MIGRATION_SCRATCH_FILE` (the hook writes the scratch copy's
   name there). Backup and rehearsal are skipped when nothing will run. It must
   exit 0 within `OPENWOP_MIGRATION_REHEARSAL_BUDGET_S` (900); over budget, the
   process group is killed. Unset is refused.

Only then does the backend build, and the migrations run at boot as they always
have.

**Local hooks** (a self-hosted Postgres, and the test suite):

```bash
OPENWOP_REHEARSAL_SOURCE_URL=postgres://me@127.0.0.1:5432/openwop \
OPENWOP_MIGRATION_BACKUP_CMD='bash scripts/lib/migration-backup-local.sh' \
OPENWOP_MIGRATION_REHEARSAL_CMD='bash scripts/lib/migration-rehearsal-local.sh' \
  scripts/deploy.sh
```

`migration-backup-local.sh` is `pg_dump -Fc` verified by `pg_restore --list`.
`migration-rehearsal-local.sh` creates `owp_rehearsal_<sha>_<ts>` on
127.0.0.1:5432, restores the dump, runs the real `applyMigrations`
(`scripts/lib/apply-pg-migrations.mjs`, which refuses any database not named
`owp_rehearsal_*`), runs `scripts/check-migration-integrity.mjs`, and drops the copy
on success or keeps it on failure.

**Cloud SQL rehearsal — a command template, run by NO script.** Review it, put it
in a hook file you own, and point `OPENWOP_MIGRATION_REHEARSAL_CMD` at it. It
restores the backup to a **scratch instance** (which costs money while it exists);
the guard line is what stops a typo from restoring over production:

```bash
#!/usr/bin/env bash
set -euo pipefail
PROD="$OPENWOP_DEPLOY_SQL_INSTANCE"; SCRATCH="${OPENWOP_REHEARSAL_SQL_INSTANCE:?}"   # e.g. openwop-app-pg-rehearsal
[ -n "$SCRATCH" ] && [ "$SCRATCH" != "$PROD" ] || { echo "scratch instance must differ from production" >&2; exit 1; }
gcloud sql backups restore "$MIGRATION_BACKUP_ID" --backup-instance="$PROD" \
  --restore-instance="$SCRATCH" --project="$OPENWOP_DEPLOY_PROJECT" --account="$OPENWOP_DEPLOY_ACCOUNT" --quiet
echo "$SCRATCH" > "$MIGRATION_SCRATCH_FILE"
cloud-sql-proxy "$OPENWOP_DEPLOY_PROJECT:$OPENWOP_DEPLOY_REGION:$SCRATCH" --port 55432 & PROXY=$!
trap 'kill $PROXY' EXIT; sleep 5
# The restored database keeps production's name; the proxy points ONLY at the scratch instance.
( cd "$MIGRATION_ROOT/backend/typescript" && OPENWOP_REHEARSAL_DB_PREFIX="$OPENWOP_REHEARSAL_DB_NAME" \
    node --import tsx ../../scripts/lib/apply-pg-migrations.mjs "postgres://$OPENWOP_REHEARSAL_DB_USER@127.0.0.1:55432/$OPENWOP_REHEARSAL_DB_NAME" )
node "$MIGRATION_ROOT/scripts/check-migration-integrity.mjs"
```

**When a migration fails on production** (the new revision never gets Ready, or
the canary breaches after migrations ran): if the revision never got Ready,
traffic never left the previous revision; if the canary breached, the backend is
**not** rolled back (see above) and stays on the new revision for a person. Either
way the scratch copy is kept for the fixer, a fix request is published, and the
exact restore command is **printed**:

```
gcloud sql backups restore <backup-id> --restore-instance=<instance> --backup-instance=<instance> --project=<project>
```

**Restoring a backup over production is never automatic.** It loses every write
since the backup was taken, so it is the user's decision alone, and nothing in
deploy.sh, the guard or the canary runs it (`scripts/test-healthy-deploys.mjs` and
`scripts/test-deploy-gates.sh` both check that).

### Verified live 2026-12-01

Read-only probes against openwop-dev as `deployer@openwop-dev`: Monitoring
`timeSeries.list`, Logging reads, `gcloud run … describe/list`, `gcloud sql
backups list` and the IAM policy. Nothing was shifted, deployed, backed up or
granted.

| Item | Result |
|---|---|
| p95 (`ALIGN_DELTA` + `REDUCE_PERCENTILE_95`, whole-window period) | OK. One `doubleValue` per revision: 01316-6sh 102 ms (32 req), 01317-vf6 137 ms (106 req), 15 min each side of the 07:38Z shift. |
| `log_entry_count` labels | Labels OK: `revision_name` is a resource label, `severity` a metric label, and the `one_of(...)` filter matches (WARNING 17/h, DEFAULT 351/h). **Signal was blind:** the backend logger wrote `level`, never `severity`, so every app line was DEFAULT. Zero ERROR entries for the service in 7 days, including `log.error` on stderr. Fixed in this PR: `observability/logger.ts` now writes `severity`. Boot noise on stderr (6 ajv "unknown format" lines per instance) stays DEFAULT. |
| Ingestion lag | OK. The newest `request_count`/`request_latencies` point closed about 47–49 s before the read, and `log_entry_count` about 1 s. 180 s leaves margin. |
| Deploy account roles | `monitoring.viewer` and `logging.viewer` are held (`testIamPermissions`: `monitoring.timeSeries.list` yes). **No Cloud SQL role:** `cloudsql.backupRuns.create` and `.list` are both denied, and `gcloud sql backups list` answers 403. The guard therefore HOLDS every release that carries a migration until `roles/cloudsql.editor` (or a custom role with `backupRuns.create/get/list`) is granted. Live `deploy.env` also lacks `OPENWOP_DEPLOY_SQL_INSTANCE=openwop-app-pg`. |
| `gcloud sql backups list --format=json` | Shape matches the guard: newest first; `id` (string), `status` (`SUCCESSFUL`…), `type`, `description` (on-demand only; automated rows have none, so matching on our description cannot hit them). Instance has automated backups on, 7 retained. Caveat: on a 403 gcloud still prints `[]` on stdout. |

Running the PR's own reader and judge (`createMonitoringClient` +
`judgeCanary`, defaults) on today's real deploys: 01316→01317 (15 min and 60 min)
and 01315→01316 (15 min) all judge **HEALTHY**: zero 5xx, p95 well under the
500 ms floor. Traffic is low, about 1–2 requests a minute outside bursts. A
15-minute window clears `minRequests` (20) mostly because of deploy.sh's own
verify and smoke burst (98 requests in the first minute). The canary's p95 is
therefore mostly the smoke routes.

This hold is not hypothetical. `migration-guard.mjs classify --base 7ed4fa9dd`
(the serving commit) `--head origin/main` already finds `postgres:57` (expand),
so the next deploy is held until both the role and the instance setting are in
place, or it ships with `--no-migration-guard`.

Still unverified, because checking it needs a write: a real `gcloud sql backups
create` (that it blocks until done, how long it takes on this tier, and whether
`--description` is echoed in `list`), and the rollback shift itself.

### The original pre-live checklist

The tests use fakes only. Check these before the first unattended night:

- `request_latencies` read with `ALIGN_DELTA` + `REDUCE_PERCENTILE_95` and a
  whole-window alignment period returns one p95 in milliseconds.
- `logging.googleapis.com/log_entry_count` is reported for `cloud_run_revision`
  with `revision_name` and a `severity` label.
- Metrics are complete about 180 s after the window (`OPENWOP_CANARY_LAG_S`).
- The deploy account can read Monitoring (`roles/monitoring.viewer`) and create
  and list Cloud SQL backups (`roles/cloudsql.editor` or a narrower custom role).
- `gcloud sql backups create` (without `--async`) blocks until done, and `gcloud
  sql backups list --format=json` carries `description`, `id` and `status`.
- Run `node scripts/lib/cloud-monitoring.mjs stats <revision> <start> <end>` and
  `node scripts/migration-guard.mjs classify --base <serving-commit>` once by hand.

## Roll-forward a new pack version

Step 6's `PACKS=$(...)` block always resolves `latest` from the registry,
so re-running steps 6–7 picks up freshly-published pack versions
automatically. Use this when a pack ships a safety fix (e.g.,
`core.openwop.http@1.1.2` after the deterministic idempotency-key fix
in commit `49dd801`).

## Roll-back

```bash
# Cloud Run keeps every revision. Roll back via traffic split:
gcloud run services update-traffic openwop-app-backend \
  --region=us-central1 --to-revisions=openwop-app-backend-00001-8hd=100
# Firebase Hosting keeps prior versions too:
firebase hosting:rollback --site=app-openwop-dev --project openwop-dev
```

> **Traffic follows latest — and a `--to-revisions` rollback PINS it.** The service's
> traffic is configured `--to-latest` (`spec.traffic: {latestRevision: true, percent: 100}`),
> so a bare `gcloud run deploy` auto-migrates 100% to the new revision (as the deploy
> steps above assume). **But the rollback command pins traffic to a *specific* revision** —
> once pinned, the service stops following latest, and every subsequent bare deploy
> **builds a new revision that comes up at 0%** (a "successful" deploy that silently ships
> nothing; prod stays on the pinned revision). After a rollback, **restore auto-migrate**
> once the fix is out, or the next deploy won't serve:
> ```bash
> gcloud run services update-traffic openwop-app-backend \
>   --region=us-central1 --project openwop-dev --to-latest
> ```
> To smoke a revision *before* it serves prod, deploy it dark and verify a tag URL first:
> `gcloud run deploy … --no-traffic`, then `--update-tags verify=<rev>`, smoke the
> `verify---…run.app` URL, then `--to-revisions=<rev>=100` (and `--to-latest` to un-pin).

## Decommissioning

```bash
gcloud scheduler jobs delete openwop-app-daily-cleanup --location=us-central1
gcloud run services delete openwop-app-backend --region=us-central1
firebase hosting:sites:delete app-openwop-dev --project openwop-dev
# Remove the custom-domain entry via the REST API DELETE on the same
# /customDomains/app.openwop.dev resource.
# Remove the GoDaddy DNS records (CNAME app, TXT _acme-challenge.app).
# Optionally restore the org policy if you decommission permanently:
gcloud resource-manager org-policies delete \
  constraints/iam.allowedPolicyMemberDomains --project=openwop-dev
# And destroy the secrets:
gcloud secrets delete openwop-session-secret
gcloud secrets delete openwop-admin-token
```

## SEO crawler prerender (ADR 0384 — the platform-origin flip)

The backend ships the crawler prerender complete: custom-domain document paths
(`/` and `/p/:slug` on a bound hostname) serve prerendered semantic HTML to all
clients as soon as the backend deploys — no operator action. The **platform
origin** (`app.openwop.dev`) is a separate, deliberate flip because Firebase
Hosting serves the SPA shell for document requests and crawlers never reach
Cloud Run until the rewrite changes:

1. **Prereqs (both required before the flip):**
   - `OPENWOP_PUBLIC_SITE_ORG_ID` — the org whose published pages the platform
     documents serve (the same org the SPA's `VITE_PUBLIC_SITE_ORG_ID` points
     at). Unset ⇒ bots fall through to the human path (no guessing).
   - `OPENWOP_SPA_SHELL_URL` (preferred) — normally
     `https://app.openwop.dev/app-shell.html`. The backend fetches Hosting's STATIC
     shell (rewrites never apply to existing static files — no loop) and caches
     it with a TTL refresh (`OPENWOP_SPA_SHELL_TTL_S`, default **60 s** —
     cut from 300 s on 2026-08-03 because the TTL *is* the outage window, not a
     freshness knob). Refreshes send `If-None-Match`, but MEASURED 2026-08-03
     Firebase does NOT honour conditional requests for this file (full 200 +
     body), so the window reduction comes from the TTL alone here; the header
     pays off only on a white-label host that answers 304. **CORRECTION (verified live
     2026-08-02): this line used to claim "no stale-asset-hash hazard" — there
     IS one, for the length of the TTL.** Hosting PRUNES the previous build's
     **CORRECTION 2026-08-08: the TTL is a FLOOR, not a ceiling.** A starved
     fire-and-forget refresh (Cloud Run CPU throttling) wedged the cache for
     16+ minutes with no error logged; fixed in #3056. If `/` is stale, force
     new instances rather than waiting, and probe with a BROWSER UA (curl gets
     the bot prerender, cached separately for an hour).
     assets, so within that window `/` serves a cached shell referencing a
     bundle that no longer exists; the request falls through the SPA rewrite and
     returns `index.html` as `200 text/html`, the browser refuses it under
     strict MIME checking, and the SPA never boots for anonymous visitors on the
     public home page. SPA routes are unaffected. It resolves itself when the
     TTL lapses — so the honest posture is: expect a ≤5-minute `/` outage after
     each frontend deploy, verify with `content_type` (never the status code —
     the rewrite makes it a misleading `200`), and lower
     `OPENWOP_SPA_SHELL_TTL_S` if that window is unacceptable.
     A refresh failure serves the last-good shell; a non-HTML body is never
     cached. (`OPENWOP_SPA_SHELL_FILE` remains for mounted-volume deploys —
     note the image does NOT bundle `frontend/react/dist`.) Do NOT flip the
     rewrite without one of these configured (the routes 404 humans honestly).
2. **The flip:** the hosting `predeploy` hook (which first runs
   `check-hosting-wire-rewrites.cjs`, so a hand-edited `firebase.json` that no
   longer covers the v2 wire refuses to deploy even without a rebuild — ADR 0614)
   renames the built shell
   (`dist/index.html` → `dist/app-shell.html`) so `/` falls through to the
   rewrite — Firebase serves an EXACT static match BEFORE rewrites, so a static
   root `index.html` would shadow the `/` document rewrite forever. The `**`
   catch-all targets `/app-shell.html`. Platform-origin document responses are
   `no-store` (the Hosting CDN strips `Vary`, so UA-branched public caching
   would be cross-audience poisonable); the backend's prerender LRU absorbs the
   cost. Change `firebase.json` hosting rewrites so `/` and `/p/**`
   (document requests ONLY — never `/assets/**`, `/api/**`, or the SSE URL)
   target the Cloud Run service instead of `/index.html`, then
   `firebase deploy --only hosting:app`. The backend UA-branches: bots get
   prerendered HTML, humans get the shell, every response carries
   `Vary: User-Agent` (cache-poisoning guard — never strip it).
   **ADR 1057 D1 — `/docs` and `/docs/**` ride the same doors** (rewrites added
   after `/p/**`; the predeploy checker refuses them after the catch-all). Bots get
   the docs prerender, a `301` for a renamed slug, or an honest `404` (unknown
   slug, a non-docs page, docs off or lapsed). `/p/<docs slug>` sends bots a `301`
   to `/docs/<slug>`. Humans get the backend-served shell, so `/docs` now shares
   the post-frontend-deploy stale-shell window `/` has, and a host with no shell
   configured answers `/docs` with `no_shell_404` (the same precondition as `/`).
   **Order: backend first, then hosting.** A rewrite that lands before the door
   404s `/docs` for everyone. After both, check the content type, not the status:
   ```
   B='Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)'
   curl -sS -A "$B" -o /dev/null -w '%{http_code} %{content_type}\n' "https://app.openwop.dev/docs/welcome?cb=$(date +%s)"   # 200 text/html, <title>Welcome
   curl -sS -A "$B" -o /dev/null -w '%{http_code}\n' "https://app.openwop.dev/docs/does-not-exist?cb=$(date +%s)"          # 404
   curl -sS "https://app.openwop.dev/sitemap.xml?cb=$(date +%s)" | grep -c '/docs/'                                          # > 0
   ```
3. **Rollback:** revert the rewrite (humans instantly back on the CDN shell),
   or `OPENWOP_SEO_PRERENDER_DISABLED=true` via `--update-env-vars` to disable
   all prerendering (custom-domain documents revert to 404) without a deploy.

Knobs: `OPENWOP_SEO_PRERENDER_TTL_S` (Cache-Control max-age, default 3600),
`OPENWOP_SEO_BOT_UA_EXTRA` (comma-separated extra UA tokens),
`OPENWOP_PUBLIC_SITE_NAME` (og:site_name/JSON-LD override; defaults to the
org's name).

**A white-label distribution's own site identity (ADR 0931).**
`OPENWOP_SYSTEM_SITE_PROFILE` replaces the demo-gated OpenWOP self-description
(og:site_name, Organization `sameAs`, home JSON-LD, the `/llms.txt` head). The
value is inline JSON or a path to a JSON file:
`{"siteName":"…","organizationSameAs":["https://…"],"homeJsonLd":[{"@type":"SoftwareApplication",…}],"llms":{"title":"…","summary":"…","body":"…"}}`
(only `siteName` is required). An invalid value logs
`system_site_profile_invalid` and the site renders with no profile, never
OpenWOP's. `OPENWOP_SYSTEM_SITE_SEEDS_DISABLED` (comma list of `blog`, `docs`,
`seo`, `marketing`) stops those built-in OpenWOP seeds writing; pages they
already wrote are left alone. Unset, both change nothing.

## Custom domains for published content (ADR 0295 + ADR 0906)

**Status on the reference deployment: the edge is NOT applied.** No external load
balancer fronts `openwop-app-backend` (measured 2026-10-07, ADR 0860), so no
customer hostname serves in prod today. Applying it costs money (ADR 0906 §
Costs) and is the operator's call.

Two halves:

- **App side (always on with the `custom-domains` toggle).** Domain rows, the
  `_openwop-verify.<host>` TXT ownership check, the leased re-check sweep, and
  the org-pinned, public-only host guard (`middleware/customDomain.ts`). The
  guard fails closed: if the domain lookup errors, only platform hosts keep
  serving and customer hosts get `503` (ADR 0906 D8).
- **Edge (one-time, operator-run).** A global external Application Load
  Balancer in front of the Cloud Run service, holding a Certificate Manager map.
  It is codified in `scripts/custom-domain-edge.sh`:

  ```
  scripts/custom-domain-edge.sh plan                       # prints every command; runs nothing
  OPENWOP_EDGE_APPLY_PROJECT=<project> \
    scripts/custom-domain-edge.sh apply                    # creates what is missing (idempotent)
  scripts/custom-domain-edge.sh verify                     # fails on any missing resource or an empty listing
  ```

  It reads the project, region, service and account from `scripts/deploy.env`. The
  certificate map name (`OPENWOP_CUSTOM_DOMAIN_CERT_MAP`) must also be set
  explicitly. Nothing has a default, so the script can never fall back onto
  another deployment's project or map.
  `apply` reserves a global IP and creates:
  - a serverless NEG on the service;
  - an `EXTERNAL_MANAGED` backend service;
  - a URL map;
  - an HTTPS proxy holding the certificate map;
  - an HTTP→HTTPS redirect;
  - both forwarding rules.

  It then appends the reserved IP as `/32` to `OPENWOP_TRUSTED_PROXY_CIDRS`
  through `update-env.sh`. That step matters because the LB appends its
  forwarding-rule IP to `X-Forwarded-For`. The Google front-end ranges are
  already trusted by default (ADR 0851). Without it, every caller behind the LB
  shares one rate-limit key. Cloud Run ingress stays `all`, because the Firebase
  `/api` rewrite still reaches the service on its run.app URL.

**Handing an existing edge to another deployment (ADR 0940).** Each deployment owns its edge.
When a deployment's own backend takes over an edge that today fronts another one:
```
scripts/custom-domain-edge.sh repoint --service <cloud-run-service> --project <edge-project> --account <acct>          # dry-run: private snapshot + plan
OPENWOP_EDGE_APPLY_PROJECT=<edge-project> \
  scripts/custom-domain-edge.sh repoint --service <cloud-run-service> --project <edge-project> --account <acct> --apply
```
What it does:
- creates `<prefix>-neg-<service>` and `<prefix>-be-<service>` in the edge's own project;
- verifies the NEG’s exact project/region/Cloud Run service and the backend’s HTTP protocol, scheme and sole NEG group;
- conditionally PATCHes only the URL-map default using the fingerprint from the original JSON snapshot. An intervening change returns 412; the script never refreshes that fingerprint to force a write.

Python 3 and gcloud are required. Before writing, it saves a private, uniquely named directory
with the original URL-map JSON, previous default and fingerprint, then the pinned project/account/map,
exact request body and nonzero request ID. The previous backend remains available.
Only a completed operation whose full read-back matches the intended change earns `rollback.sh`.
That rollback uses the saved post-apply fingerprint and refuses a newer operator change.

An ambiguous response is resumed with the **same directory**, preserving the original request ID/body:
```
OPENWOP_EDGE_APPLY_PROJECT=<edge-project> scripts/custom-domain-edge.sh repoint --resume <snapshot-directory>
OPENWOP_EDGE_APPLY_PROJECT=<edge-project> bash <snapshot-directory>/rollback.sh
```
A dry run issues no rollback script. Repeating a verified rollback reports that the original
configuration is already present and performs no write. Move the five
`OPENWOP_CUSTOM_DOMAIN_*` settings to the new backend and unset them on the old one in the same
change: two backends must never write one certificate map.

**Per-domain certificates.** Set by `OPENWOP_CUSTOM_DOMAIN_EDGE`:

- `manual` (default) — the operator issues each certificate. For every domain
  that shows ownership VERIFIED in the app, run
  `scripts/custom-domain-edge.sh host <hostname>`. It prints the commands; it
  does not run them. Certificates use **DNS authorization**
  (`PER_PROJECT_RECORD`), not load-balancer authorization. That way a
  certificate can go active before the customer moves traffic, and it works
  behind a customer CDN. (This replaces the retired
  domain-cert-commands.sh script, which used load-balancer authorization.)
- `gcp-certificate-manager` (ADR 0906 P1) — the app creates each domain's DNS
  authorization, certificate and map entry itself once the TXT verifies, and
  shows the customer the CNAME to add. It needs `OPENWOP_CUSTOM_DOMAIN_CERT_MAP`
  (the map `apply` created) and a runtime service account allowed to manage
  Certificate Manager resources in that map (ADR 0906 D7).

**Customer DNS.**
- Subdomains: a `CNAME` to the edge hostname.
- Apex: an `A` record to the LB IP (never a `CNAME` at `@`).

**Serving.** Requests on a verified hostname reach ONLY that org's public
pages, funnels and storefront. Budgets per minute, all fixed-window:
- **Page share per client IP:** `OPENWOP_CUSTOM_DOMAIN_IP_REQS_PER_MIN`, default 120.
- **Page ceiling per host:** `OPENWOP_CUSTOM_DOMAIN_REQS_PER_MIN`, default 600.
- **The site's own style, font and script files (`/_rt/`), per IP and per host:**
  `OPENWOP_CUSTOM_DOMAIN_FILE_IP_REQS_PER_MIN` (default 600) and
  `OPENWOP_CUSTOM_DOMAIN_FILE_REQS_PER_MIN` (default 6000). They spend no page budget.
- **Visitor-runtime lanes (ADR 1015), per IP and per host:**
  `OPENWOP_CUSTOM_DOMAIN_BEACON_IP_REQS_PER_MIN` (default 240) and
  `OPENWOP_CUSTOM_DOMAIN_BEACON_REQS_PER_MIN` (default 1200).
- **Unserved paths:** a path the host doesn't serve (a scanner's `.env` probes)
  is charged only to that IP's own budget, `OPENWOP_CUSTOM_DOMAIN_MISS_IP_REQS_PER_MIN`
  (default 60). It never touches a page budget.

The app-wide limits per client IP (`OPENWOP_RATELIMIT_IP_READ_REQS_PER_MIN`,
`OPENWOP_RATELIMIT_IP_REQS_PER_MIN`) also count pages, pictures, the shop and forms.
The site's own files and its statistics and consent calls have app-wide limits of
their own, per IP over all sites: `OPENWOP_RATELIMIT_IP_SITE_FILE_REQS_PER_MIN`
(default 3000) and `OPENWOP_RATELIMIT_IP_SITE_CALL_REQS_PER_MIN` (default 600). Keep
each at least as high as the per-IP share above, or that share never applies.

The client IP is the trusted-proxy walk (`host/clientIp.ts`), which treats
`OPENWOP_CUSTOM_DOMAIN_LB_IP` as our own proxy hop. Leave that variable unset
and every visitor behind the load balancer counts as one client. The re-check sweep
(`OPENWOP_CUSTOM_DOMAIN_RECHECK_MS`, default 6 h) demotes a domain whose TXT
record disappears to `failed`; the row is disabled, never deleted.

## Trusted (Tier-1) plugin packs

To serve openwop-team-signed plugin packs in the MAIN frame (ADR 0367): mount a
public keyring (`OPENWOP_TRUSTED_PACK_KEYS_DIR`, e.g. the committed
`deploy/trusted-keys/`), optionally a revocation list
(`OPENWOP_TRUSTED_PACK_REVOCATIONS`), and enable the `trusted-plugins` toggle
(default OFF — the runtime kill switch). Signature + revocation are re-verified
at every serve; any miss falls back to the Tier-2 sandbox. Full review/signing/
rotation/revocation recipe: [`docs/trusted-pack-publishing.md`](docs/trusted-pack-publishing.md).

## White-label distributions (ADR 0366)

A distribution manifest (`distributions/<name>.json`) composes a build: include-mode (`"bundles": ["commerce"]` — core + named bundles; the licensing-safe direction) or exclude-mode (Phase-1). Build with `OPENWOP_DISTRIBUTION=<name>` set for BOTH halves (`npm --prefix backend/typescript run build`, `npm --prefix frontend/react run build`); the generated registries tree-shake excluded features out of both artifacts, and the build REFUSES to fall back to the full registry silently. Validate every manifest + the bundle catalog with `node scripts/gen-distribution.mjs --check` (or `npm run ci:distribution`, which also builds the slim proof). Deploy per distribution exactly like the default (backend first, then hosting); the slim boot must stay green under `OPENWOP_REQUIRE_BEHAVIOR=true`.

**A distribution that leaves out `operator-console` has no data alerts and no Operations console (ADR 1241 U8).** The non-sellable `operator-console` grouping holds `data-health` and `operations` (with the heartbeat, free-tier and runtime-posture consoles). Data health owns the token-only alerts routes (`/host/openwop-app/data-health/alerts` and `…/alerts/evaluate`), so the alert notifier (`scripts/alert-notify.mjs`, the Compose sidecar, the Fly/Render cron) and the Azure pass driver (`deploy/azure/alerts.bicep`) get a 404 there and page `notifier.backend-unreachable`. `scripts/preflight-deploy.sh`'s hint to read `/host/openwop-app/operations/profile-census` needs `operations` too. Keep the grouping in any include-mode manifest for an install you alert on; the default build always has it.

**Chunk budgets do not transfer between distributions — a SLIM build can make a chunk BIGGER (measured 2026-08-28).** `check-bundle-budget` runs after `vite build` and is calibrated against the DEFAULT build. Excluding features can *inflate* an individual chunk, so a named distribution can fail the gate with nothing actually being too big:

| build | `DocumentEditorPage` |
|---|---|
| default | 77.9 kB raw / **27.2 kB gzip** — passes |
| `kicktodo` | 543.0 kB raw / **172.6 kB gzip** — fails the 150 kB chunk ceiling |

Same source file, **6.3× larger gzip in the smaller build**. The mechanism is co-tenant dependency sharing: in the default build (953 chunks) Rollup hoists dependencies shared by several features into common chunks; exclude those co-tenants and nothing else imports the shared code, so it inlines into the one surviving chunk.

**Both obvious fixes are traps.** Raising `CHUNK_GZIP_BUDGET` (or adding a `PER_CHUNK_GZIP_BUDGET` override) hides a real signal for the default build, where that ceiling was tuned against measured chunk weights. Code-splitting the page is work against a chunk that is 27 kB in the build the budget exists to protect. **The right question is whether the feature belongs in that distribution at all** — which is how the case above resolved: `document-editor` was in the KickTodo build only through a bundle-name collision, and removing it took the chunk with it.

Which half of the gate still means something on a named distribution:

- **The ENTRY budget transfers and stays honest.** A slim build's entry chunk is a subset of the default's, so it should never exceed it — measured 124.6 kB (kicktodo) against 128.5 kB (default), same 130 kB ceiling. A slim build breaching the ENTRY budget is a real finding.
  - **An adopter that ADDS its own features is not a subset (ADR 0874 amendment,
    2026-10-18).** Its registered route metadata, and any code it must run at boot,
    sits in the entry on top of the host's. Declare that share in the manifest
    rather than raising the host ceiling:
    `"entryShareBytes": 830, "entryShareReason": "route metadata + eager offline sign-out cleanup"`.
    The cap is 1024 B gzip. The gate then reports `host 129.0 kB + '<name>' declared
    entry share N B`, so the host's own number stays visible. The `default`
    distribution cannot declare one. Measure the share before you declare it:
    build with and without your features and compare.
- **The non-entry 150 kB chunk ceiling does NOT transfer.** It was chosen relative to default-build chunk composition (see the comments in `frontend/react/scripts/check-bundle-budget.mjs`, which cite measured default-build weights such as `documentSchema` 146.3 kB and `wardley` 141.9 kB). Under a different composition those weights change, so a breach is not evidence of a size problem until you have measured the same chunk in the default build.

**So the first diagnostic step for a distribution build that reds this gate is to build the DEFAULT distribution and measure the same chunk.** If default passes, it is a composition artifact, not a size regression.

**Regenerate before you measure.** `vite.config.ts` substitutes a GENERATED `src/features/registry.distribution.ts` that `scripts/gen-distribution.mjs` writes in the `prebuild` hook. Running bare `vite build` reuses whatever was generated last — so a manifest edit does not reach the artifact and the build silently measures a distribution that no longer exists. Use `npm run build` (which runs `prebuild`), or run `node scripts/gen-distribution.mjs` explicitly first. The tell is an unchanged chunk hash across builds that should have differed.

**Composing a distribution (ADR 0366 P3):** the marketplace's distribution composer (`/marketplace/distribution`; it lived on `/marketplace/bundles` until the ADR 0820 §7 UI store redesign) browses the bundle catalog and exports an include-mode manifest. Commit it as `distributions/<name>.json` in a reviewed PR (the review IS the security gate — no runtime path mutates the build), then `OPENWOP_DISTRIBUTION=<name> npm run build:distribution` produces both artifacts. Note: `gcloud run deploy --source .` image builds always build the DEFAULT distribution (the Docker builder carries only the backend subtree); build a named distribution locally/CI and deploy its artifacts explicitly.

## Chat + retention runtime knobs (operator reference)

The 2026-07-14/15 incident-response work added these env knobs — all read at
call time (no rebuild), all merge-updatable via `--update-env-vars`:

- `OPENWOP_PROVIDER_429_RETRY_MS` — backoff before the ONE retry a
  rate-limited model call gets on both chat dispatch seams (tool loop AND
  single completion). Default `4000`; `0` disables the retry entirely.
- `OPENWOP_GROUP_ROOM_TOOL_LOOP=true` — restores the agent TOOL LOOP for
  group conversations (advisory boards / project convenes). Default OFF: group
  rooms take one completion per advisor voice, because a cadence of
  tool-looping advisors fires up to 5×N model calls back-to-back and bombards
  provider rate limits (the 2026-07-14 silent-board incident); advisor
  grounding rides prompt-side knowledge injection either way.
- `OPENWOP_RETENTION_SWEEP_ENABLED=true` + `OPENWOP_RUN_RETENTION_DAYS` +
  `OPENWOP_WEBHOOK_DELIVERY_RETENTION_DAYS` — ADR 0287 engine retention
  (whole-run cascade incl. artifacts; hourly; audit-row tombstones). LIVE in
  prod since 2026-07-15 at 30/14 days. `0`/unset = off (fail-safe default).
  > **ADR 1172 (2026-11-27):** for `OPENWOP_RUN_RETENTION_DAYS`, *unset* now
  > means **180 days on an install created on 0.24.0 or later** (durable
  > storage only). Installs created earlier keep the old meaning (unset = keep
  > forever). `0` is still off everywhere. Data Health shows which applies.
- `OPENWOP_NOTIFICATIONS_RETENTION_DAYS` + `OPENWOP_NOTIFICATIONS_MAX_PER_RECIPIENT`
  — ADR 0566 inbox retention, a leg of the same hourly sweep (so it also needs
  `OPENWOP_RETENTION_SWEEP_ENABLED=true`). Both OFF unless set (`0`/unset = off).
  Recommended values: **180** days and **2000** rows. The age window deletes rows
  older than N days whatever their status; the cap trims each recipient's rows
  above N, archived rows first, then read rows, oldest first, and never an unread
  row. A row linked to an OPEN approval or interrupt is never deleted; a link that
  no longer resolves protects its row only until it is twice the window old.
  Held tenants are skipped. Each tick logs `notification_retention_swept`
  `{deleted, exempt, tenants}` and writes one `governance.retention.purged` audit
  row per tenant (feature `notifications`). Preview with the dry run below first:
  it reports `notifications.ageWouldDelete` / `capWouldDelete` / `exempt`.
- `OPENWOP_RETENTION_SWEEP_DRY_RUN=true` — preview before you enable any of
  the above. Each hourly tick logs `retention_dry_run` (would-delete counts
  per store, engine tables, ADR 0371 run candidates, anon-tenant candidates)
  plus one `retention_dry_run_slot` per tenant and classification that would
  lose rows, and deletes NOTHING: no row, no lease, no audit row. It wins over
  `OPENWOP_RETENTION_SWEEP_ENABLED`, and it also holds back the ADR 0371 run
  sweep. A governance purger that cannot be counted safely is listed in
  `notCounted` and not run. The cache and ledger hygiene (idempotency TTL,
  kv age-out, webhook secret retirement) keeps running, as it does with the
  sweep off. Read the counts, then unset it and set the real knobs.
- `OPENWOP_RELAY_DELIVERY_LOG_RETENTION_DAYS` (default `7`; unset, `0` or
  invalid reads as `7`) — ADR 1043 RELAY-LOG-RETENTION-1. Rows of
  `messaging_delivery_log` (each names the contact a relay or connector talked
  to) older than this are deleted on the retention daemon's default-on half,
  hourly, skipping tenants under legal hold. Not affected by
  `OPENWOP_RETENTION_SWEEP_ENABLED`; held back by the dry run.
- `OPENWOP_WEBHOOK_SECRET_ROTATION_OVERLAP_S` (default `86400`, valid
  `60`–`604800`; anything else falls back to the default) and
  `OPENWOP_WEBHOOK_VERIFY_PER_TENANT_PER_MIN` (default `10`, per instance) —
  RFC 0201 / ADR 0747 Standard Webhooks: the advertised
  `webhooks.secretRotation.overlapSeconds`, and the per-tenant budget of
  endpoint-verification requests an opted-in registration may send. Neither
  needs setting in production; the conformance lane sets `60` / `1000`.
  **Reachability caveat:** an opted-in registration succeeds only if the
  endpoint answers the verification POST within 10 s, through the same egress
  guard deliveries use — a suite receiver on loopback is refused in prod
  exactly as its deliveries would be (front it with `OPENWOP_WEBHOOK_RECEIVER_URL`).
- `OPENWOP_KNOWLEDGE_SYNC_DAEMON_ENABLED` — the **kill-switch** for knowledge-sync
  spend (ADR 0107 / ADR 0605, Drive/OneDrive/Dropbox/Box → KB, on each source's
  schedule). **WF-KB-3 / KSWF-1 note:** the bespoke cadence *daemon* is gone — the
  recurring sync is now a per-source scheduler job running the `knowledge-sync.run`
  workflow (the gmailSync twin). This env var **still works, unchanged** as the
  host-wide stop: it is now checked inside the `knowledge-sync` surface's `runOnce`
  (`knowledgeSyncGate.ts` `syncEnabledFor`), so a fired job that finds it engaged
  is a typed skip with **zero egress**. **Defaults ON**; set it to any of `false` /
  `0` / `off` / `no` / `disabled` (case-insensitive) — this is the control to reach
  for during a third-party-egress or embedding-spend incident:
  ```
  gcloud run services update openwop-app-backend \
    --update-env-vars OPENWOP_KNOWLEDGE_SYNC_DAEMON_ENABLED=false \
    --region us-central1 --project openwop-dev
  ```
  Because it defaults ON, its polarity is INVERTED vs the `=== 'true'` opt-ins
  above: a value it does not recognise leaves sync RUNNING. That is why it accepts
  the whole falsy set rather than the single literal `false` (ADR 0583 § D5).
  Per-tenant spend is separately gated in the same `syncEnabledFor` — the
  `knowledge-sync` toggle AND the plan entitlement, both fail-closed — so this var
  is the blunt host-wide stop, not the per-tenant control. (Note: with the switch
  engaged, a source's job still *fires* on cadence and immediately skips — no
  egress, but an empty run row per source per cadence; to also stop the fires,
  disable the sources or the feature toggle.)
- `OPENWOP_ANON_TENANT_RETENTION_DAYS` — ADR 0372 anon-tenant lifecycle:
  tears down `anon:*` tenants with no HUMAN activity (non-scheduler run or
  chat update) for N days, via the account-delete teardown quartet; max 5
  tenants per hourly tick, audit-tombstoned. `0`/unset = off (the default —
  this deletes business kv, so enabling is an explicit operator call;
  suggested value once wanted: `14`).

## Image generation / editing (ADR 0401)

- **BYOK only** — users store an OpenAI / Google / **Replicate** key (Providers page);
  the editor affordances (Generate / Edit-with-AI on every image field) are
  honest-off until a key exists. No operator env needed for dispatch.
- **Spend ceiling:** images meter under the ADR 0106 media budget as a per-tenant
  daily COUNT — env default `OPENWOP_IMAGE_MAX_PER_DAY` (50; 0 = uncapped), per-org
  override in the superadmin Governance panel (`images` field; explicit 0 = uncapped
  for that org).
- Replicate output fetches are pinned to `replicate.delivery`/`api.replicate.com`
  (https, uncredentialed, 25 MiB/image) — no other egress is possible from the
  image path.

## Video generation (ADR 0404, ADR 0411, ADR 1051)

- **Spend ceiling:** `OPENWOP_MEDIA_DAILY_VIDEO_JOBS` — per-tenant daily video UNITS
  (an avatar job weighs 1, a text/image-to-video job `OPENWOP_T2V_COST_UNITS`, default
  3). **Unset = 10.** **`0` = paid video DISABLED** (not uncapped). Uncapped is the
  explicit value `unlimited`. The per-org override in the superadmin Governance panel
  (`videoJobs`) follows the same rule. Units are reserved by CAS before the provider
  call, and given back only when the provider provably did not take the job.
- **Providers:** HeyGen (avatar) and Runway (text/image-to-video) are Connections
  (`api_key`, `adapterOnly`); any member with `workspace:write` can add a personal key,
  an admin an org one. Runway defaults follow its published API (`api.dev.runwayml.com`,
  version `2024-11-06`, models in `features/creative-video/host/runwayModels.ts`);
  `OPENWOP_T2V_API_BASE` / `OPENWOP_T2V_DEFAULT_MODEL` override them.
- **Kill switch:** `OPENWOP_CREATIVE_VIDEO_ENABLED=false` stops the routes and the
  workflow surface.
