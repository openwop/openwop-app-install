# ADR 1225 — Search quality: an honest embedder label, hybrid as measured, a recall gate, declared adapter limits, and a pgvector fallback

Status: Accepted (2026-12-09). P1, P2 implemented; the rest open

Date: 2026-12-03

Plan tasks: VEC-5, VEC-7, VEC-8, VEC-9, VEC-10 (Data A+ plan, Wave 3 / WS13). Records which of
VEC-4's two shapes stands. VEC-3 and VEC-6 are ADR 1184 P2 and P4 and are not redecided here.

Host-only: no wire change, no RFC.

## Context

Most of WS13's "search quality" tasks were decided before the plan was written, by ADR 0904
(2026-10-17) and ADR 1184 (2026-11-28). The plan's task list reads as if they were open. Measured
on the `docs/data-aplus-adr-breakdown` worktree:

| Plan task | What exists | Where | What is left |
|---|---|---|---|
| VEC-5 default embedder (plan decision D7) | The resolution order is built: per-collection `embeddingSpec` → the collection's explicit `provider` choice (tenant BYOK) → the operator host arm (`OPENWOP_KB_HOST_EMBEDDER`, never for `anon:` tenants, optional tenant allowlist) → `local-hash-v1` | `features/kb/kbService.ts:448-464`; `host/headlessAi.ts:762-768` (ADR 0904 D1) | The label. A collection on the local embedder shows the chip "Embedded by: built-in model" (`frontend/react/src/features/kb/i18n/en.ts:42`). "Embedder unavailable — keyword search only" (`en.ts:45`) is shown only when a *provider* embedder did not resolve (`KnowledgeBasePage.tsx:1016-1019`). Nothing tells the user that the built-in model matches words, not meaning. |
| VEC-7 hybrid for every query | `hybrid` is already the default mode, not opt-in (ADR 0904 D5): `envDefaultMode` returns `hybrid` when the persisted lexical index is configured, or when the collection has at most 5,000 chunks; otherwise `dense`. Fusion is Reciprocal Rank Fusion, k = 60, 24 candidates per channel. | `kbService.ts:55-56, 584, 597-601, 2627-2643`; `features/kb/lexicalIndex.ts:76-91` | One hole: a collection over 5,000 chunks on an install without the persisted lexical index defaults to `dense`. |
| VEC-8 retrieval test set | A labelled corpus exists and runs in the gate: 110 documents, 60 queries, 4 locales, 3 query kinds, graded relevance. The harness scores recall@5, MRR and nDCG@10 and the test asserts the whole report **equals** a committed baseline. | `test/fixtures/kb-eval/corpus.json`; `scripts/kb-eval/harness.ts:34-74`; `scripts/kb-eval/baseline.json`; `test/kb-0904-fair-fusion.test.ts:166-171` | No recall@10. No floor (an equality pin goes red on any change, including an improvement, and says nothing about "good enough"). 60 queries, not about 200. Memory backend only: no run against real pgvector. |
| VEC-9 O(n) adapters | Three vector backends and three search backends. `memory` and `durable` are full scans and say so in comments. Nothing declares it in code, and nothing limits it. | `host/inMemorySurfaces.ts:871-905, 1461`; `host/durable/durableData.ts:9-14, 80-103, 116-`; `host/vector/pgVectorVector.ts`; `host/search/openSearchSearch.ts` | The policy. |
| VEC-10 extension detection | `CREATE EXTENSION IF NOT EXISTS vector` runs at first use; `verifyPgVectorBackend` runs before listen and any failure exits the process. | `pgVectorVector.ts:83, 985-987, 1139, 1266-1271`; `index.ts:953-962` | There is no fallback and no Data Health check. `features/data-health/service.ts` has no vector or search check at all. |

Other facts the decisions rest on:

- **`local-hash-v1` is feature hashing** (`aiProviders/localEmbedding.ts:1-11, 44-56`): a token is
  hashed to a bucket, so cosine tracks word overlap. It is a keyword signal stored as a vector.
- **The persisted lexical index exists only beside pgvector.** Its tables are created in the pgvector
  adapter's boot DDL and it runs on that adapter's pool (`pgVectorVector.ts:1157-1160, 1251`;
  `host/vector/pgLexical.ts:1-20`). A `tsvector` column needs no extension.
- **A lexical-only search over a collection without the persisted index re-reads the whole
  collection** (`kbService.ts:1262-1265`), whatever its size.
- **No deploy pack selects pgvector today** (`grep -rn "pgvector\|OPENWOP_SURFACE_VECTOR" deploy/`: no
  match), and Compose runs `postgres:16-alpine` (`deploy/compose/docker-compose.yml:24`), which has
  no vector extension. Packs are ADR 1217's work, not this ADR's: its D2 puts a pgvector image in the
  Compose small-team override for new installs, and its D1 preflight lists the extension as
  recommended. It does not select the pgvector backend in any pack.
- **The real-Postgres lane does not run the pgvector tests.** `scripts/pg-live-lane.sh:55` lists
  `test/*-postgres-live.test.ts`. The pgvector files are `pgvector-live`, `pgvector-hnsw-live`,
  `pgvector-embedder-identity-live` and `kb-pg-lexical-live`; they read their own DSN variables or
  Docker and skip otherwise.
- **Subject memory and the product index are dense-only on the local embedder**
  (`host/subjectMemory.ts:252`, `features/discovery/productEmbeddingIndex.ts:187`). Subject memory
  falls back to a recency list when the vector call throws (`subjectMemory.ts:291-295`).

### Boundaries audit

| Concept | The one owner | Reused, not rebuilt |
|---|---|---|
| Retrieval and fusion | `kbService.search` / `tenantRetrieve`; `lexicalIndex.ts` `rrfFuse` | No second ranker. |
| Embedder resolution | `host/headlessAi.ts` (ADR 0904 D1) | No new resolver; this ADR adds no arm. |
| Embedder identity | `host/vector/embedderIdentity.ts` (ADR 1184 D1) | The "is this semantic" answer is derived from the id's provider. |
| Retrieval evaluation | `scripts/kb-eval/harness.ts` + `test/fixtures/kb-eval/corpus.json` | The corpus grows; no second fixture. |
| Backend selection | `host/surfaceBackends.ts` | The adapter profile is a field on the existing registry. |
| Multi-instance honesty | `host/storageFamilyAdvert.ts` `processLocalStorageFamilies` (ADR 0867 D2) | Reused for the Data Health code. |
| pgvector boot | `pgVectorVector.ts` `registerPgVectorAdapter` / `verifyPgVectorBackend` | The fallback is a state of that adapter. |
| Operator view | `features/data-health/service.ts` `buildDataHealthReport` + `scripts/doctor.mjs` | Two new checks; no new page. |
| Real-Postgres tests | `scripts/pg-live-lane.sh` (ADR 1200 SEC-6) | The pgvector variant joins that lane. |

## Decision

### D1 — VEC-5: ADR 0904 D1 is the default; the local embedder is labelled keyword matching

The resolution order stays exactly as built. Plan decision D7 ("the operator's provider when
configured, else local") is the operator host arm. One clarification the plan did not make: a
tenant's own BYOK key is **not** used unless the collection chose `provider`. Using it by default
would spend a customer's key without a choice, so that stays.

What changes is the label, in three places, from one function:

- `embedderIsSemantic(embedderId)` in `host/vector/embedderIdentity.ts`: `false` when the id's
  provider is `local`, `true` otherwise.
- `CollectionQuality.embedder` gains `kind: 'semantic' | 'keyword'`. The KB page chip for `keyword`
  reads "Keyword matching (built-in, no AI provider)" in the four locales, replacing "Embedded by:
  built-in model". The search response's existing `embedding.mode: 'local'` is unchanged.
- Model-facing text: ADR 0904 D11 already requires the `openwop:knowledge.search` description to be
  generated from the resolved configuration. It must say "keyword matching" under the local
  embedder. Whether it does today was not re-verified; P1 checks and pins it.

No flag. No stored data changes. Existing installs see the new wording on upgrade.

> **NOTE 2026-12-09 (P1, decided where D1 was silent):**
> - **An unresolved provider reports `kind: 'keyword'`.** D1 derives the kind from the embedder
>   id, and a provider collection whose embedder does not resolve has no id. Its search runs
>   lexical-only (`searchDetailed` labels it `lexical-only`), so `keyword` is what it gets. The chip
>   for that case keeps its own line, "Embedder unavailable — keyword search only".
> - **The tool text stays ONE fixed string.** ADR 0904 D11 chose a configuration-independent
>   description so the tool block stays byte-stable for prompt caching, and one
>   `openwop:knowledge.search` call can span collections on different embedders. Checked in P1: it
>   said "semantic and keyword retrieval" in every configuration, which the local embedder makes
>   false. So instead of a per-configuration string, it now says what is true everywhere: "keyword
>   matching over its document collections, plus meaning-based matching where a collection uses an
>   AI embedding provider". The `core.rag.retriever-*` description and the `kb-researcher` prompt
>   (`vendor.openwop-app.kb.agents` 1.0.3 → 1.0.4) say the same. Pinned in
>   `agent-prompt-tool-ids.test.ts` and `kb-1225-embedder-kind.test.ts`. This answers open question 4.
>
>   > **CORRECTED 2026-12-10 (review of #6724):** "says what is true everywhere" was false as
>   > written. The quoted wording promised keyword matching in every collection. A `dense`
>   > collection has no keyword channel: a collection can choose `dense`, the
>   > `OPENWOP_KB_RETRIEVAL_MODE=dense` setting applies it to every collection, and `envDefaultMode`
>   > picks it above 5,000 chunks when there is no persisted keyword index. The fixed string now
>   > reads "keyword matching, meaning-based matching, or both, depending on each collection's
>   > settings; meaning-based matching only where a collection uses an AI embedding provider". The
>   > same wording is in the `core.rag.retriever-*` description, the `kb-researcher` prompt and the
>   > pack description, still `vendor.openwop-app.kb.agents` 1.0.4 (unpublished). The pins now
>   > require the per-collection phrase and refuse "plus meaning-based". Not changed here, and
>   > recorded as follow-ups: `feature.kb.nodes` describes itself as "Semantic search", and the
>   > user-facing `retrievalModeDense` label reads "Standard (semantic)", which the local embedder
>   > makes false in the same way.
> - **The chip key.** `embedderProvenance_none` ("Embedded by: built-in model") is removed, and the
>   new `embedderKeyword` key holds the D1 wording in en, es, fr and pt-BR. It lives in the lazily
>   loaded `kb` namespace, so the entry and i18n chunks do not grow.

### D2 — VEC-7: hybrid with RRF is the default as built; the fusion method does not change

- Fusion: Reciprocal Rank Fusion, k = 60, 24 candidates per channel, deterministic id tiebreak. It
  is score-scale-free, so cosine and BM25 combine without calibration, and it is replay-safe with
  nothing recorded (ADR 0113, ADR 0904 D4/D5). ADR 0904's measurement on the corpus: hybrid beat
  dense on recall@5 with both embedders (0.742 → 0.850 local, 0.842 → 0.942 Gemini).
- "Every query" means every KB retrieval that does not carry an explicit per-collection or
  `OPENWOP_KB_RETRIEVAL_MODE` choice of `dense`. An explicit choice is still honoured.
- The hole (over 5,000 chunks, no persisted lexical index, default `dense`) is not closed by forcing
  hybrid: in-memory BM25 over a collection that size re-chunks it on every query. It is closed by D4
  and D5: that state exists only on an install whose vector backend is a full-scan adapter, which D4
  labels and limits, or on a pgvector install whose extension is missing, where D5 keeps the lexical
  tables.
- Subject memory and the product index stay dense on the local embedder. Fusing a second keyword
  channel with a keyword-hash channel adds cost for no measured gain. Out of scope.

### D3 — VEC-8: grow the existing corpus, add recall@10 and a floor, run it on real pgvector in the opt-in lane

- **One fixture.** `test/fixtures/kb-eval/corpus.json` grows from 60 to 200 queries over the same
  fictional knowledge base (documents grow only as the new queries need). Kinds and locales keep the
  current proportions. Queries are hand-written with graded relevance, as today. No query or label
  is generated by a model at test time.
- **No paid embedder in the gate.** The gate run uses `local-hash-v1` on memory storage, as
  `runKbEval` does now. It is deterministic, so the equality pin against `baseline.json` stays: any
  retrieval change shows as a diff.
- **recall@10** joins `scoreQuery` and `Metrics` beside recall@5.
- **A floor, separate from the pin.** `baseline.json` gains `floors: { hybrid: { recallAt10 } }` and
  the test asserts `report.single.hybrid.overall.recallAt10 >= floor`. The pin says "this changed";
  the floor says "this is no longer good enough", and it is the assertion a person may not edit in
  the same PR that lowers the measured value without a note in this ADR. The floor is the value
  measured in P2 minus 0.02, and it is not accepted below **0.85**: hybrid already scores 0.850 at
  recall@5 on the current queries, and recall@10 cannot be lower than recall@5 on the same queries.
  If the 200-query measurement lands under 0.87, the fixture or the retrieval is fixed first.

  > **MEASURED 2026-12-09 (P2):** on the 200-query set (local-hash, memory), `hybrid` recall@10 is
  > **0.920**, over the 0.87 bar, so **`floors.hybrid.recallAt10` = 0.90**. For comparison: recall@5
  > 0.850, MRR 0.772, nDCG@10 0.801. `dense` recall@10 0.803 (recall@5 0.725) and `hybrid+rerank`
  > 0.898. The default lane resolves to `hybrid` and scores the same as it. By kind, hybrid recall@10
  > is exact-term 0.979, keyword 1.000 and paraphrase 0.773: paraphrase is where the local embedder's
  > keyword matching shows (D1). The mixed-mode `multi` lane is 0.738.
- **Real pgvector.** A new `test/kb-eval-postgres-live.test.ts` (named to match the lane's glob)
  runs the same corpus through the registered pgvector adapter and the persisted lexical index in
  the lane's scratch database, and asserts the same floor. The lane fails a file that skips, so it
  cannot pass vacuously. It needs a Postgres with the `vector` extension available; the local
  fixture has 0.8.7 (ADR 1184). The lane also takes the four existing pgvector files (see
  Amendments), because today no lane runs them.
- **A provider embedder** (`npm run kb:eval -- --provider`) costs money per run. It stays a manual
  run on an install with a key and a budget. Not in any gate. Deferred.
- **Per release.** The committed `baseline.json` at the release tag is the record of recall@10 for
  that release.

> **NOTE 2026-12-09 (P2, decided where D3 was silent):**
> - **The floor also holds for a new `default` lane.** The eval sets each lane's mode explicitly,
>   so a floor on `single.hybrid` alone could never go red when the *default* mode changed. That is
>   the second sabotage the plan names. The report therefore gains `default: { mode, lane }`: the
>   eval collection before any mode is set, searched through `tenantRetrieve` (the path
>   `ctx.knowledge` and the chat tool take). `floorFailures` asserts the hybrid floor on both
>   `single.hybrid` and `default.lane`. D2 makes hybrid the default, so a default that is not hybrid,
>   or scores worse than hybrid, is below the floor.
> - **The floor and the pin are separate soft assertions** in one test, so a red names which one
>   moved.
> - **`--write-baseline` keeps `floors`.** It re-pins the measured report and copies the committed
>   floors unchanged. Only a person edits a floor. A baseline without `floors` is refused
>   (`splitBaseline`).
> - **How the 140 new queries were written.** Four writer sub-agents each read every document of
>   their locale in full and labelled every document that answers a query. They worked from a
>   written brief that forbade running any search or the harness, so the set was not tuned to the
>   engine. The brief also forbade rewording an existing query. The labels are fixed in the fixture.
>   No model runs at test time, which is the rule D3 states. The split is en 101, es 33, fr 33,
>   pt-BR 33, and by kind exact-term 73, keyword 63, paraphrase 64. No documents were added: every
>   query is answerable from the existing 110. Twenty queries carry a second, grade-1 label. In the
>   es, fr and pt-BR documents topics overlap little, so nearly every query there has exactly one
>   relevant document.

### D4 — VEC-9: every vector and search adapter declares its query cost; full-scan adapters are labelled and limited, not replaced

`registerSurfaceAdapter` takes an optional `profile`, and `surfaceBackends.ts` holds the built-in
profile for `memory`:

| Surface | Backend | `queryCost` | Shared across instances |
|---|---|---|---|
| vector | `memory` | `scan` | no |
| vector | `durable` | `scan` | yes |
| vector | `pgvector` | `indexed` (exact below 10,000 rows per namespace, HNSW above; ADR 1184 D7) | yes |
| search | `memory` | `scan` | no |
| search | `durable` | `scan` | yes |
| search | `opensearch` | `indexed` | yes |

A registered adapter without a profile fails a ratchet test (P3), so an operator's or a future
adapter cannot be silently unlabelled.

For a `scan` vector adapter:

- **Warn** at `OPENWOP_VECTOR_SCAN_WARN_ROWS` rows in one namespace (default 10,000, the same number
  as ADR 1184's HNSW trigger): `vector_scan_large` logged once per namespace per process, and the
  Data Health check goes to `attention`.
- **Limit** at `OPENWOP_VECTOR_SCAN_MAX_ROWS` (default 50,000). `OPENWOP_VECTOR_SCAN_LIMIT=warn|enforce`.
  Under `enforce`, an **upsert** that would grow a namespace past the limit fails with the typed
  error `vector_namespace_scan_limit`, which names pgvector as the fix. A **query is never refused**:
  data already stored must stay readable.
- **Defaults.** `enforce` on an install first booted on the release that ships this or later
  (`host/appVersion.ts` install provenance, the ADR 1172 mechanism). `warn` on every older install,
  so nothing that works today starts failing on upgrade. The env var overrides both.
- The row count is the size the adapter saw on its last scan of that namespace, kept in a bounded
  in-process map (the shape of ADR 1184's `mine` map). It is a bound, not an exact limit: each
  instance counts for itself, and the first write to a namespace this process has not scanned is
  not checked.
- Both defaults are proposals. The cost of one durable scan at 10,000 and 50,000 rows of 256
  dimensions is **not measured**; P3 measures it and fixes the numbers before the limit ships.

Multi-instance: `memory` is process-local and ADR 0867 D2 already withholds its family from the
advert on a multi-instance host. That is the "unsupported" mark; Data Health now shows it (D5).
`durable` is shared and correct there, only slow, so it is supported within the limit. The `search`
surface gets the profile and the Data Health line but no limit: only packs write to it, and no host
feature does.

### D5 — VEC-10: boot tells "extension missing" from "database broken", and may fall back to keyword search when the operator says so

- **Detection.** Before `CREATE EXTENSION`, the adapter reads `pg_extension`
  (`EXTENSION_VERSION_SQL`, already in the file). If the extension is absent and the `CREATE` fails,
  the outcome is `extension-missing`, with the SQLSTATE kept. Every other failure (unreachable DSN,
  wrong width, a blocked column upgrade) is unchanged and still fatal.
- **`OPENWOP_VECTOR_PG_ON_MISSING_EXTENSION=fail|keyword`, default `fail`.** `fail` is today's
  behaviour with a better message: it names the extension, the two fixes (create it as a database
  superuser, or use an image that ships it) and the `keyword` option. No install changes behaviour
  on upgrade.
- **`keyword`.** Boot continues. The adapter registers in a `dense-unavailable` state:
  - `upsert` and `query` throw the typed `vector_backend_unavailable`. They never fall back to the
    memory store: that would be the durability lie `surfaceBackends.ts` forbids.
  - The lexical tables are still created, so keyword search scales. This needs the boot DDL split
    into "extension and vector table" and "lexical tables".
  - `vectorDenseAvailable()` is exported by the adapter module. `kbService` reads it before a
    hydrate, an inline upsert and a query; when false, ingest stores documents and chunks and skips
    the vector write, and search takes the existing lexical-only path
    (`kbService.ts:2569-2589`), labelled.
  - Subject memory already degrades to recency. The product index's behaviour on a throwing vector
    surface was not verified; P4 pins both.
  - The state is read once per boot. Installing the extension and restarting restores dense search;
    the KB re-hydrates each collection on its first search, as it does after any deploy. Once ADR
    1184 P2 makes persisted vectors the source of truth, the missing vectors are the re-embed job's
    input (ADR 1184 P4).
- **A deploy pack may set `keyword`** where the operator brings their own database. That choice
  belongs to ADR 1217 D1, which decides that no pack sets the variable: the default stays `fail`,
  the preflight names the missing extension, and the operator sets `keyword` themselves.

**Data Health** gains two checks, on the cheap pass, also printed by `scripts/doctor.mjs`:

| Check | Code | Status | When |
|---|---|---|---|
| `vector-search` | `ann` | ok | pgvector, an HNSW index is valid for the current embedder |
| | `exact` | ok | pgvector, no index (below the trigger, `off`, or unsupported width or version) |
| | `extension-missing` | attention | `keyword` fallback active; names the fix |
| | `scan` | info | a full-scan backend, largest namespace seen under the warn rows |
| | `scan-large` | attention | a full-scan backend, a namespace over the warn rows; params carry the size and the limit mode |
| | `process-local` | attention | `memory` on a multi-instance host |
| | `unreadable` | unknown | the adapter state could not be read |
| `search-embedder` | `operator` | ok | the operator host embedder is configured |
| | `keyword` | info | no operator embedder: new collections match keywords unless a workspace picks its own provider |

The page reuses the existing check row; the strings are added in en, es, fr and pt-BR.

### D6 — VEC-4: ADR 1184 D7 stands

The plan asked for an HNSW index per dimension with a partial index per embedder. ADR 1184 D7 built
one partial index, for the install's current embedder, and serves every other embedder's rows
exactly. That stands. A deployment has one width (the column is `vector(N)`, ADR 0867 D5), so "per
dimension" is one index. An index per historical embedder would charge about 1.8 ms per written row
(ADR 1184's measurement) for rows a re-embed is about to replace.

## Alternatives weighed

| Option | Why rejected |
|---|---|
| Ship a real local semantic model (ONNX MiniLM or similar) as the zero-config default | Tens of MB in the image and hundreds of MB of RAM per instance on a container sized at 512 MiB (ADR 1192 PQ-3 already had to cut DuckDB to fit). It would also change every collection's signature and re-embed every install on upgrade. |
| Weighted score fusion instead of RRF | Needs per-embedder calibration of cosine against BM25. RRF needs none and is the measured default. |
| Replace the durable full-scan adapters (SQLite `sqlite-vec`, an in-process HNSW) | A native dependency per platform, or a graph that must be rebuilt per process and cannot be shared across instances. The scale answer already exists (pgvector, OpenSearch). |
| Refuse to boot a multi-instance host on a `scan` adapter | It boots and works today. Expand-only: label and limit instead. |
| Always fall back when the extension is missing | Silently changes what an operator who selected pgvector gets, against ADR 0867's "a selected engine must work before taking traffic". Opt-in keeps that rule as the default. |
| A second, generated retrieval fixture | Model-written queries and labels are not ground truth, and two fixtures drift. |
| A floor only, no equality pin | Loses the "any change is visible" property ADR 0904 P0 relies on. |

## Phased plan

| Phase | Scope | Test, and the sabotage that reds it | Rollback |
|---|---|---|---|
| P1 | D1: `embedderIsSemantic`, `CollectionQuality.embedder.kind`, the chip in 4 locales, the tool description check | Backend: a local collection reports `keyword`, a provider one `semantic`. Frontend: the chip text. Sabotage: return `true` for `local` ⇒ red. | Revert the PR; no data. |
| P2 | D3 gate half: 200 queries, recall@10, `floors`, baseline regenerated | `kb-0904-fair-fusion.test.ts` equality plus the floor. Sabotage: change `DEFAULT_RRF_K` to 1 ⇒ equality red; switch the default mode to `dense` ⇒ floor red (dense recall@5 is 0.742 today). | Revert; fixture only. |
| P3 | D4: adapter `profile`, the ratchet, the warn log, the limit behind `OPENWOP_VECTOR_SCAN_LIMIT`, the measurement that fixes the two defaults | Unit: an upsert past the limit is refused under `enforce` and accepted under `warn`; a query is never refused; an old-provenance install resolves `warn`. Ratchet: an adapter registered without a profile ⇒ red. | `OPENWOP_VECTOR_SCAN_LIMIT=warn`, no rebuild. |
| P4 | D5: detection, the env var, the `dense-unavailable` state, the DDL split, `vectorDenseAvailable()` in the KB, subject memory and product index pinned | Unit with a fake runner whose `CREATE EXTENSION` fails: `fail` ⇒ boot check throws with the new message; `keyword` ⇒ boot passes, vector calls throw typed, KB search returns lexical-only hits, ingest stores chunks. Sabotage: fall back to the memory factory ⇒ red. | Unset the env var (default `fail`). |
| P5 | D5 Data Health: both checks, doctor output, 4 locales | Service test per code; page test for `extension-missing` and `scan-large`. Sabotage: report `ann` without reading the index set ⇒ red. | Revert; read-only. |
| P6 | D3 live half: `kb-eval-postgres-live.test.ts`; the lane also lists the four pgvector files, which learn `OPENWOP_PG_TEST_DSN` | `npm run ci:pg-live` on the local Postgres 15 + pgvector fixture. Sabotage: drop the embedder filter from `nearestSql` ⇒ the eval floor and the identity file both red. **Blocked on a quiet machine** (no gate running); zero spend. | Remove the files from the lane list. |
| P7 | A scale bench script (10k, 100k, 1M rows in one namespace, p50/p95, exact vs ANN), opt-in, never in the gate | Records numbers into this ADR. **Blocked on time and disk on a quiet machine, and on ADR 1184 open question 5** (the counts CTE grows with the namespace). Zero spend. | Not shipped code. |

Nothing here needs cloud spend. A provider-embedder eval run is deferred to an install with a key
and a budget.

### Implementation record

| Phase | What landed | Test | Sabotage witnessed (2026-12-10) |
|---|---|---|---|
| P1 | `embedderIsSemantic` (`host/vector/embedderIdentity.ts`); `CollectionQuality.embedder.kind`; the KB chip "Keyword matching (built-in, no AI provider)" in en/es/fr/pt-BR (`embedderKeyword`, lazy `kb` namespace); the knowledge tool descriptions and the `kb-researcher` prompt (`vendor.openwop-app.kb.agents` 1.0.4) | `test/kb-1225-embedder-kind.test.ts` (local ⇒ `keyword`, BYOK and operator ⇒ `semantic`, unresolved ⇒ `keyword`, tool text); `agent-prompt-tool-ids.test.ts`; FE `enrichmentControl.test.tsx` "the embedder kind chip" | `embedderIsSemantic` returns `true` for `local` ⇒ 2 red (predicate and local collection). The chip ignores `kind` ⇒ the keyword chip leg is red. |
| P2 | `corpus.json` grows from 60 to 200 queries (no new documents); recall@10 in `scoreQuery` and `Metrics`; a `default` lane; `floors` in `baseline.json` (0.90), kept by `--write-baseline`; `splitBaseline` and `floorFailures` shared by the CLI and the test; baseline regenerated | `kb-0904-fair-fusion.test.ts`: the equality pin and the floor, as soft assertions; recall@10 unit leg | `DEFAULT_RRF_K` = 1 ⇒ the equality pin is red. The floor held, so this is the "this changed" signal only. The default mode set to `dense` ⇒ the floor is red (`default (dense) recall@10 0.8025 < floor 0.9`) and so is the pin. |

## A+ exit test

From the plan, corrected:

1. Recall@10 for `hybrid` on the 200-query set is at or above the committed floor, in the gate
   (local embedder, memory) and in the real-Postgres lane (pgvector). Lowering the measured value
   reds the gate. *(Plan: unchanged in intent; the plan did not say which embedder or backend.)*
2. Query time from 10 thousand to 1 million vectors in one namespace stays within a bound recorded
   by P7. *(Plan said "flat". It cannot be flat until ADR 1184 open question 5 is done; the bound is
   set from the first measurement, and this item is blocked until then.)*
3. A cold start serves a query without re-embedding. *(This is ADR 1184 P2's exit test, not this
   ADR's. Listed so WS13's exit is complete.)*
4. Data Health shows the vector engine state and the embedder kind, and `vector_query_slow` /
   `vector_rows_gauge` (ADR 0871) carry query time and size. *(Plan said "query time and recall on a
   dashboard". Recall has no production signal: there is no ground truth for a live query. It is a
   release-time number, item 1.)*
5. Removing an adapter's profile, or reporting `ann` for a missing extension, reds a test.

## Evaluation matrix

| Question | Answer |
|---|---|
| Feature package / owner | `kb` (D1–D3, always-on, no toggle); host infrastructure for D4–D5 (`host/surfaceBackends.ts`, `host/vector/`); `data-health` for the checks |
| Toggle or flag | No feature toggle. Env: `OPENWOP_VECTOR_SCAN_WARN_ROWS`, `OPENWOP_VECTOR_SCAN_MAX_ROWS`, `OPENWOP_VECTOR_SCAN_LIMIT`, `OPENWOP_VECTOR_PG_ON_MISSING_EXTENSION` |
| Workflow / node pack / agent pack / chat | None new. `feature.kb.nodes`, `ctx.knowledge` and `openwop:knowledge.search` read through the same `kbService` and inherit every change. The tool description stays test-pinned. |
| Public surface | No new route. `GET …/kb/…/quality` gains one field. Data Health gains two checks. |
| RBAC and tenant isolation | Unchanged. The KB doors keep their gates; Data Health stays superadmin-only and fail-closed. The Data Health params carry sizes and modes, never a tenant id or a namespace name. |
| Replay / fork safety | Fusion stays deterministic with nothing recorded. The `keyword` fallback changes live results only; a `kb.rag` node's recorded output still replays verbatim. A scan-limit refusal is a typed failure on a live write, never on a replayed one. |
| Postgres and SQLite | D1–D3 identical. D4 applies to `memory` and `durable` on both. D5 is Postgres-only; on SQLite `vector-search` reports `scan`. |
| Install profiles | Evaluation: `scan` + `keyword`, labelled. Production: pgvector, `ann` or `exact`, and an operator embedder if the operator pays for one. |
| Frontend | The KB page chip and the existing Data Health page and `ui/` rows. No new page, no chat UI. |

## RFC verdict

Host-extension only, no RFC. `embedderId`, the adapter profile, the fallback state and the typed
errors are host-internal; the RFC 0018 vector surface contract and the v2 `vectorStore` advert are
unchanged (the advert already omits a backend it cannot name, `storageFamilyAdvert.ts`). If a pack
ever needs to see "dense unavailable" as a normative error code, that is an RFC 0018 revision.

## Plan-vs-architecture corrections

1. **VEC-5 and VEC-7 were mostly done.** ADR 0904 D1 and D5 built the default embedder order and the
   hybrid default six weeks before the plan. What is left is a label and one size hole.
2. **VEC-8 is an extension, not a build.** A 60-query corpus with a gate test exists. The plan's
   "about 200 questions" and recall@10 are added to it.
3. **VEC-4**: one partial index for the current embedder (ADR 1184 D7), not one per dimension and
   embedder (D6).
4. **VEC-9 "replace or mark unsupported"**: neither. Declared, labelled and limited. `memory` on a
   multi-instance host was already withheld (ADR 0867 D2).
5. **VEC-10 "fall back"** is opt-in. The default stays fail-fast (ADR 0867).
6. **"Query time flat to 1M"** depends on ADR 1184 open question 5; **"recall on a dashboard"** has
   no production signal.
7. **The plan's install-profile table** says the evaluation profile is "keyword search, labelled as
   keyword search in the UI". Before this ADR the label did not exist.

## Amendments this ADR makes

- **ADR 1184, § Phases**, add under the table:
  > **NOTE 2026-12-03 (ADR 1225 D6):** the Data A+ plan's VEC-4 asked for an index per dimension
  > with a partial index per embedder. D7's single partial index for the current embedder is what
  > stands; ADR 1225 records why. ADR 1225 D5 also adds a `dense-unavailable` adapter state for a
  > missing extension, which P2 (persisted vectors) and P4 (re-embed) must treat as "vectors
  > missing", not as "no documents".
- **ADR 0867, at the paragraph on storage-engine boot checks**, add:
  > **CORRECTED 2026-12-03 (ADR 1225 D5):** a missing `vector` extension is now told apart from
  > every other pgvector boot failure. It is still fatal by default. With
  > `OPENWOP_VECTOR_PG_ON_MISSING_EXTENSION=keyword` the host boots, vector calls fail typed, and
  > the KB serves keyword search. It never falls back to the memory store.
- **ADR 1200, § SEC-6**, add:
  > **NOTE 2026-12-03 (ADR 1225 D3/P6):** the lane's glob (`*-postgres-live`) misses
  > `pgvector-live`, `pgvector-hnsw-live`, `pgvector-embedder-identity-live` and
  > `kb-pg-lexical-live`, which read their own DSN variables. ADR 1225 P6 adds them to the lane's
  > file list and makes them accept `OPENWOP_PG_TEST_DSN`, and adds `kb-eval-postgres-live`.
- **ADR 0904, D5**, add:
  > **NOTE 2026-12-03 (ADR 1225 D3):** the P0 eval gains recall@10, 200 queries and a committed
  > floor beside the equality pin.

## Open questions

Assumptions made instead of asking:

1. The floor rule (measured minus 0.02, never under 0.85) is acceptable. The number itself is
   written into this ADR by P2. *(Written 2026-12-09: 0.920 measured, floor 0.90.)*
2. 10,000 and 50,000 rows are the starting scan numbers, to be confirmed by P3's measurement.
3. New installs get `enforce` for the scan limit; existing installs get `warn`.
4. The tool description under the local embedder may need a wording change; P1 finds out. *(Answered 2026-12-09: it did. See the D1 note.)*
5. Not verified: how the product index behaves when the vector surface throws; whether the KB's
   inline ingest tolerates a skipped vector write without other changes. P4 covers both.
