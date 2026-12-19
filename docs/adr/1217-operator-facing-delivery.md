# ADR 1217 — Operator-facing delivery: packs, runbooks, upgrade notes, and operator-added features

Status: Accepted (P1 implemented 2026-12-05; P2–P10 open)
Date: 2026-12-03
Plan tasks: WL-9, WL-10, WL-11, WL-13, WL-15, MAN-3, MAN-12, MAN-13

The Data A+ plan reaches an operator through five things: the deploy pack they
installed from, the runbooks in the bundle, the "Upgrading from" notes, what the
running app tells them, and whether their own features still build after an
upgrade. This record decides each. Its one finding with teeth: the data-catalog
ratchet ships in the bundle and fails an operator's own `npm test` the moment
they add a collection. Host-only: no wire change, no RFC.

## Context

Measured on this worktree on 2026-12-03.

**Deploy packs.** Six packs ship (`deploy/{compose,gcp,fly,render,aws,azure}`),
and `build-whitelabel-zip.sh:284-290` fails the build if one is missing. ADR
1201 gave each a tier parameter. None has a preflight. The nearest thing is a
required-env loop in `deploy/gcp/up.sh:82-89`. No pack sets object versioning:
the only mentions are prose (`deploy/gcp/README.md:77`, `deploy/RESTORE.md:179`).

**Compose.** `deploy/compose/docker-compose.yml:24` runs `postgres:16-alpine`,
which has no vector extension. MinIO is `minio/minio:latest` behind the optional
`blob` profile (`:136-138`). The tier defaults to `evaluation` (`:60`).
`docker-compose.backup.yml` adds a `pg_dump` sidecar and raises the default to
`small-team` (`:26-29`). ADR 1201 D9 labels Compose "evaluation and small
teams": production belongs on a managed database. The plan's WL-10 asks for a
"Compose production override".

**Operator-added features.** ADR 1031 gives an adopter repo its own paths:
`backend/typescript/src/adopter/features/<id>/`, composed after the upstream
list (`features/index.ts:26,235`). A `DurableCollection` registers itself when
constructed (`host/hostExtPersistence.ts:567`), declared or not, and
`buildDataCatalog` reports an undeclared one as `declared: false` with the owner
guessed from the namespace prefix (`host/dataCatalog.ts:185-209`). ADR 1182's
"White-label" paragraph (three sentences) is the only text on the subject.

**The ratchet ships, and it is at zero.**
`backend/typescript/test/adr1169-data-catalog.test.ts` is outside
`test/steward/`, so it is in the bundle. It boots the app with every composed
feature, adopter features included, and:

- case 1 (`:61-69`) requires the built catalog to equal the committed
  `docs/data-catalog.json`;
- case 2 (`:75`) requires `summary.undeclared <= UNDECLARED_CEILING`, which is
  `0` (`:41`).

So an operator who adds one collection reddens case 1 whether or not they
declare it, and case 2 if they do not. Regenerating fixes case 1 by rewriting
`docs/data-catalog.json`, a file upstream also rewrites, so every later sync
conflicts on a 13,963-line file. Not measured on a real adopter repo; read from
the test.

**No codemod exists** (no `codemod` or `declare-collections` script under
`scripts/` or `backend/typescript/scripts/`). Upstream reached zero undeclared
without one.

**Data Health** (ADR 1167) is always on and superadmin-only
(`features/data-health/feature.ts:5`). It has 17 check ids. None reports
undeclared collections as such. Its P3, a banner for a pending operator action,
is not built. `releases.json` is not in the backend image, so the running app
cannot know a release's `operatorActions`.

**Shipped and stripped.** The bundle strips `docs/steward/`, `docs/research/`,
`.claude/`, `.github/` and `backend/typescript/test/steward/`
(`build-whitelabel-zip.sh:122-127`). It ships `deploy/`, `scripts/`, `docs/adr/`,
`docs/data-catalog.json`, and twelve allowlisted root documents including
`DEPLOY.md`, `RELEASES.md`, `CHANGELOG.md` and `ARCHITECTURE.md` (`:149-155`).
One shipped file points into a stripped path today: `ARCHITECTURE.md:122` sends
the reader to `docs/research/feature-data-map.md`.

**"Upgrading from".** `CHANGELOG.md` has the blocks (ADR 0052 D6). The release
skill writes them by hand from `upgrade-plan` output. Nothing checks a block
exists when the manifest says an operator must act.

**Boundaries audit.**

| Concept | Owner | This ADR |
|---|---|---|
| Tier and targets | `host/recoveryTier.ts`, `deploy/recovery-tiers.json` | read by the preflight |
| What the running install reports | `features/data-health/service.ts` | one new check |
| Reading that report from a shell | `scripts/doctor.mjs` | unchanged; the preflight is its before-deploy half |
| Collection declarations and catalog | `host/dataCatalog.ts`, ADR 1182 | unchanged API |
| What an adopter receives | the strip list in `build-whitelabel-zip.sh` | one more check on the result |
| Upstream-only tests | `backend/typescript/test/steward/` | the ratchet moves there |
| Operator notes | `CHANGELOG.md`, ADR 0052 D6 | a content rule |
| Shell banners | `chrome/RateLimitBanner.tsx` pattern, `ui/` `<Notice>` | reused |

## Decision

### D1 — One preflight for six packs: it names what is missing before anything is deployed

`scripts/pack-preflight.mjs --pack <name> [--tier <tier>] [--env-file <path>]`.
Node, no dependencies, shipped. It reads `deploy/pack-requirements.json`: per
pack and tier, the settings that must be present and the ones the tier
recommends.

| Checked | Required for | Message names |
|---|---|---|
| `OPENWOP_STORAGE_DSN` is Postgres | `small-team`, `production` | the variable, and that SQLite is the evaluation tier |
| `OPENWOP_BYOK_ENCRYPTION_KEY` is 64 hex | every tier outside ephemeral mode | the variable and the `openssl rand -hex 32` command, never the value |
| `OPENWOP_BYOK_KMS_KEY` | `production` | the variable and DEPLOY.md step 12 |
| A durable blob backend | `production`; recommended for `small-team` | the pack's bucket setting, and that media stays in the database without it |
| `OPENWOP_RECOVERY_TIER` declared and consistent | every tier | the same contradictions `recoveryTierStartupErrors` refuses |
| The pack's backup setting for the tier | `small-team`, `production` | the template variable (retention, HA, PITR), or for Compose the backup overlay |
| Bucket versioning and lifecycle (ADR 1218 D3) | recommended | the pack's variable |
| Vector extension available | recommended | the pack's setting; that with pgvector selected the host refuses to boot without it, unless `OPENWOP_VECTOR_PG_ON_MISSING_EXTENSION=keyword` is set, and then search is keyword only (ADR 1225 D5) |

Exit 0 when nothing required is missing, 1 otherwise, 2 on bad usage. It reads
files and environment only: no cloud call, no credentials, nothing sent.

**Two halves, no overlap.** The preflight answers "is my configuration complete"
before a deploy. `doctor.mjs` answers "what does the running install observe"
after. Each pack's README makes the preflight its first step and the doctor its
last.

**"As each workstream lands."** A workstream that adds an infrastructure
requirement adds a row to `pack-requirements.json` in the same PR. A test
(`adr1217-pack-requirements.test.ts`) requires every pack to have an entry for
every requirement, even if the entry is `not-applicable` with a reason.

**Vector search per pack (decided here, as ADR 1225 D5 asks).** No pack sets
`OPENWOP_VECTOR_PG_ON_MISSING_EXTENSION`. The default stays `fail`, so a pack
that selects the pgvector backend against a database without the extension
refuses to boot, and the preflight names the missing extension first. An
operator who brings their own database without it sets `keyword` themselves;
the preflight prints that option beside the finding.

### D2 — Compose gets a small-team override, not a production one

`deploy/compose/docker-compose.small-team.yml`, used with the base and backup
files:

- the `db` image becomes `pgvector/pgvector:pg16` (same major version);
- MinIO runs without the profile, pinned to a dated tag, and the backend's
  `OPENWOP_BLOB_*` variables point at it;
- it declares `OPENWOP_RECOVERY_TIER=small-team`;
- the README's restore section is `scripts/restore-drill.sh` against the
  sidecar's newest dump, and `deploy/RESTORE.md` for a real restore.

**It never declares `production`.** ADR 1201 D9 stands: production on Compose
means an external managed Postgres, and the README says so.

**Existing Compose installs are not changed.** The base file keeps
`postgres:16-alpine`. An existing data directory was written by the Alpine
image. Starting a Debian-based image on it changes the C library under every
text index. This is a known PostgreSQL hazard (collation order differs between
musl and glibc); it was not measured here. So the override is for new installs.
An existing install moves by dump and restore, with the sidecar's dump, and the
README gives the steps. MinIO `latest` in the base file is left as it is for the
same reason: an upgrade must not swap an operator's image.

### D3 — An operator's own collection is never red; it is reported

1. **The constructor stays.** `new DurableCollection(...)` without a declaration
   keeps working, with no removal date. The plan's "deprecation notice for two
   releases" implied removal after them. `defineCollection` itself calls the
   constructor (ADR 1182 D4), and an upgrade must not break an operator's build.
2. **One boot log line**, `collections_undeclared { count, namespaces }` (first
   20 names), when the count is above zero. Once per boot, not per call.
3. **A Data Health check**, `undeclared-collections`: `ok` at zero; otherwise
   `info`, never `attention`, with the count, the first 20 names and the codemod
   command. An undeclared store works. What it lacks is a declared erasure and
   retention, and the check says that.
4. **The ratchet moves to where only upstream runs it** (D4).

### D4 — The catalog ratchet is limited to this repo by where it lives (MAN-13)

The test splits:

| File | Lane | Holds |
|---|---|---|
| `test/steward/adr1182-data-catalog-ratchet.test.ts` | steward, stripped from the bundle | committed catalog equals built (today's case 1); `UNDECLARED_CEILING` (case 2); `SCHEMALESS_CEILING` (case 2b); "declared but never registered" |
| `test/adr1169-data-catalog.test.ts` | shipped | declaration validation (cases 3, 3b, 4, 5); the catalog builds and is sorted; every namespace in the committed catalog that the app still registers has an equal entry |

The shipped test tolerates namespaces the committed catalog does not have: it
prints them as "your collections, not in the upstream catalog", and passes. An
operator never regenerates `docs/data-catalog.json`. The file stays upstream's
and stops conflicting on sync.

The steward lane is the existing mechanism for "tests an adopter must not run"
(`steward-lane-ratchet.test.ts`). Its definition is the strip list, so "this
repo's features" is decided by construction, not by guessing which namespace is
whose.

### D5 — The codemod drafts; it never activates a declaration (MAN-3, WL-11)

`backend/typescript/scripts/draft-collection-declarations.mjs`, shipped. It
boots the app in memory the way the catalog test does, takes every
`declared: false` entry, and writes
`backend/typescript/src/adopter/collectionDeclarations.draft.ts`: one
`declareCollection` call per namespace, with what can be read mechanically
(namespace, owner from the adopter feature directory, `tenantKey: 'indexed'`
when the collection has a tenant index) and a `REVIEW:` comment on every field
that needs a person: `pii`, `erasure`, `retention`, `references`.

**The draft file is not imported.** A declaration is read by the teardown walk
(ADR 1191) and the delete engine (ADR 1188). A guessed `tenantKey` or an empty
`pii` list that nobody checked would be acted on. The operator reviews, renames
the file to `collectionDeclarations.ts`, and `gen-adopter-features.mjs` imports
it when it exists. Malformed declarations fail at import, as upstream's do.

The plan's MAN-3 meant this codemod for upstream's own migration. Upstream is at
zero undeclared without it. Its remaining user is the operator.

### D6 — "Upgrading from" notes are checked against the manifest, and the banner shows what the app can observe (WL-15)

**Notes.** `check-migration-integrity.mjs` gains a rule for the `latest` entry:
if it has a required stop, is not rolling-safe, or has a non-empty
`breakingConfig`, `backfills`, `requiresBackfills` or `operatorActions`, then
`CHANGELOG.md` has an "Upgrading from" block for that version, and the block
contains every conversion id and every `operatorActions` sentence verbatim. The
release skill generates the block's body from
`upgrade-plan.mjs <previous> --json`, then edits around it. The rule applies
from the first release cut after it lands. Published notes are not rewritten.

**Banner (ADR 1167 P3).** A superadmin sees one shell banner when the shallow
Data Health report has at least one `attention` check: "N things on this install
need an operator", linking to `/data-health`.

- It reads the existing `GET /host/openwop-app/data-health` (no `deep`), once per
  page load, for superadmins only. No new route, no new store.
- It follows the `RateLimitBanner` placement and uses the `ui/` notice
  primitives. Dismissal is per browser session and per set of check codes, so a
  new problem shows again.
- `info` and `unknown` never raise it. A running conversion is not an operator
  action.
- `OPENWOP_DATA_HEALTH_BANNER=off` hides it. The page is unaffected.

**What the banner cannot show.** A release's `operatorActions` are sentences in
a manifest the image does not contain. They reach the operator through the
notes and `upgrade-plan`. Where an action has an observable effect (an
undeclared tier, a missing object store, a paused conversion), a Data Health
check already covers it, and the banner follows that.

**No toggle.** Plan task WL-12 asked for the new admin pages to be features with
toggles. ADR 1167 D5 decided Data Health is always on, superadmin-only and
stores nothing, and the catalog page followed. The banner inherits that. WL-12
is not this ADR's task; the conflict is recorded so nobody builds a toggle to
satisfy it.

### D7 — Operator runbooks live in shipped paths, and a check proves it (WL-13)

- **Homes.** Recovery and restore: `deploy/RESTORE.md`. Deploy, env and key
  rotation: `DEPLOY.md`. Per-pack steps: `deploy/<pack>/README.md`. Upgrade
  notes: `CHANGELOG.md`. Nothing an operator is told to read may sit under a
  stripped path.
- **The check.** `check-whitelabel-build.sh` gains a step: for every shipped
  Markdown file in the homes above plus `README.md`, `RELEASES.md` and
  `ARCHITECTURE.md`, every relative link and every backticked repo path that
  starts with `docs/`, `deploy/` or `scripts/` resolves inside the zip. The same
  step scans the `action` strings in `features/data-health/service.ts`, because
  those are instructions too.
- **First fix:** `ARCHITECTURE.md:122` points to `docs/data-catalog.json` and the
  catalog page instead of the stripped research file.

### D8 — `feature-data-map.md` becomes a pointer (MAN-12)

`docs/research/feature-data-map.md` (340 lines, a July snapshot with a November
re-measure on top) is replaced by a short file: the catalog is
`docs/data-catalog.json`, the live view is Settings → Deployment → Data catalog,
the declaration API is ADR 1182, and the old body is in git history at a named
commit. The file keeps its path so the four files that link to it
(`ARCHITECTURE.md`, `docs/research/app-seeding-strategy.md`,
`docs/research/data-gaps.md`, `docs/steward/DATA-ASSESSMENT.md`) still resolve.
It holds no counts.

### Existing installs, both backends, the tiers

Nothing here changes stored data or a default. The banner and the new check
appear after an upgrade and only describe. The preflight and codemod are scripts
an operator chooses to run. Both backends behave the same; the preflight treats
SQLite as the evaluation tier, as `resolveRecoveryTier` does.

## Alternatives weighed

- **Tag each collection with its origin at registration, and ratchet only the
  upstream ones.** Rejected: collections register at module load, before any
  feature object exists, so origin would come from import order or a stack
  trace. The steward lane gives the same result with no new mechanism.
- **Keep the ratchet shipped and add an operator catalog file it also accepts.**
  Rejected: the operator still goes red once per collection until they
  regenerate, which MAN-13 rules out, and it adds a second catalog file.
- **Let the codemod write live declarations with conservative values.**
  Rejected: there is no conservative `tenantKey`. A wrong one misdirects
  teardown.
- **A preflight script per pack, in the pack's own language.** Rejected: six
  scripts in four languages checking the same eight things would drift. One
  table, one script.
- **Switch the Compose base image to pgvector.** Rejected: it changes the image
  under existing data directories on `git pull`.
- **A `GET /data-health/summary` route for the banner.** Rejected: the shallow
  report is already the cheap one, and a second route is a second place for the
  authorization check.
- **Copy `releases.json` into the image so the banner can list operator
  actions.** Rejected: the sentences are not machine-checkable, so the banner
  could never clear them.

## Phased plan

| Phase | What | Test, and the sabotage that reddens it | Blocked on |
|---|---|---|---|
| P1 | D4: split the catalog test | Steward file keeps today's reds (add an undeclared store). New shipped case: a namespace absent from the committed catalog passes and is printed. Sabotage: move `UNDECLARED_CEILING` back into the shipped file and add an adopter-path collection in the test (red). | — |
| P2 | D3: boot log line and `undeclared-collections` check, four locales | `adr1167-data-health.test.ts` new case: one undeclared store gives `info` with its name, never `attention`. Sabotage: return `attention`. Page test: the code renders in each locale. | — |
| P3 | D5: the drafting script and the generator's optional import | Script test on a fixture adopter feature: the draft exists, is not imported, and has a `REVIEW:` on `pii`. Sabotage: emit `collectionDeclarations.ts` directly. | P1 |
| P4 | D7: the shipped-link check and the `ARCHITECTURE.md` fix | A zip with a link into `docs/steward/` fails the smoke. Sabotage: revert the `ARCHITECTURE.md` fix. | — |
| P5 | D8: the pointer file | P4's check | P4 |
| P6 | D1: requirements table, preflight, README first steps | `adr1217-pack-requirements.test.ts` and a script test per tier. Sabotage: delete one pack's entry; remove the 64-hex check. | — |
| P7 | D2: the Compose override and README | `adr1201-deploy-pack-tiers.test.ts` extended: the override never names `production`; the base image is unchanged. Sabotage: set the base image to pgvector. | — |
| P8 | D6 notes rule | Integrity-gate test: a manifest entry with `backfills` and no block fails. Sabotage: drop one id from the block. | ADR 1215 P1 |
| P9 | D6 banner | Component test: shown on one `attention`, hidden on `info` only, hidden for a non-superadmin (no request made), re-shown when the code set changes. Sabotage: count `info`. | — |
| P10 | A live Compose install from the override, and a dump-and-restore move from the base image | ADR 1218's Compose qualification | Machine time (Colima on the 8 GB machine, through `heavy.sh`) |

Rollback, every phase: revert the commit. P7's files are new, so removing them
changes no existing install.

### Implementation record

| Phase | Commit | Test |
|---|---|---|
| P1 (D4, MAN-13) | branch `fix/catalog-ratchet-steward-lane` (this PR) | `test/steward/adr1182-data-catalog-ratchet.test.ts` holds the old cases 1, 2 and 2b unchanged (exact match, `UNDECLARED_CEILING = 0`, `SCHEMALESS_CEILING = 607`, declared-but-never-registered, `OPENWOP_UPDATE_DATA_CATALOG=1`). `test/adr1169-data-catalog.test.ts` (shipped) registers an undeclared `adopter-fixture:widget` before building the catalog and passes: cases 1 (builds, sorted), 1b (every upstream namespace still registered equals its committed entry), 1c (the operator collection is printed as "your collections, not in the upstream catalog" and reported `declared: false`), 1d (a changed upstream entry is caught), and validation cases 3–5. The same fixture in the pre-split file reddened cases 1, 2 and 2b (the schemaless count also rises to 608), and reddens the steward copy the same way. |
| P5 (D8, MAN-12) | branch `docs/feature-data-map-pointer` (#6649, after #6655) | `docs/research/feature-data-map.md` is now a pointer to `docs/data-catalog.json`, the `/data-catalog` page and ADR 1182. The old body is at `e0841337d`. It landed before P4: the pointer links only to shipped files (`docs/data-catalog.json`, `docs/adr/`) and to its two companions beside it, so P4's shipped-link check has nothing new to catch. P4 still owns the `ARCHITECTURE.md` link fix. Docs only, no test run. |

## A+ exit test

1. A sample operator feature with one undeclared collection, added under
   `src/adopter/features/`, passes the shipped `npm test` after an upgrade with
   no edits, appears on the catalog page as undeclared, and raises the
   `undeclared-collections` check as `info`.
2. The drafting script produces a draft for it that changes nothing until
   renamed.
3. The stripped bundle passes its smoke with the link check: no shipped operator
   document points at a stripped path.
4. `pack-preflight` on each of the six packs, with an empty env file, exits 1
   and names every required setting for the tier.
5. The release gate refuses a release whose manifest names a conversion the
   notes do not.
6. A superadmin on an install with an `attention` check sees the banner; a
   non-superadmin's browser makes no Data Health request.

## Evaluation matrix

| Question | Answer |
|---|---|
| Feature package / owner | No new package. The check and banner belong to the existing always-on `data-health` feature; the rest is `scripts/`, `deploy/` and the test lanes. |
| Toggle or flag | No feature toggle (ADR 1167 D5). `OPENWOP_DATA_HEALTH_BANNER=off` hides the banner. |
| Workflow / node pack / agent pack / chat | None — host infrastructure. |
| Public surface | None new. The existing superadmin route gains one check. |
| RBAC and tenant isolation | `requireSuperadmin` on the route, fail-closed; the banner is not rendered and makes no request for other roles. The check names namespaces, never rows or tenants. The preflight prints variable names, never values. |
| Replay / fork safety | Untouched. |
| Frontend | The existing Data Health page renders the new check from its code in en, es, fr and pt-BR. The banner reuses the shell banner pattern and `ui/` primitives. No new page, no chat UI. |

## RFC verdict

Host-extension only. Deploy packs, scripts, a superadmin check under
`/host/openwop-app/*`, documentation and a test's location. Nothing on the wire.
No RFC.

## Plan-vs-architecture corrections

1. **WL-10 "Compose production override".** Compose is "evaluation and small
   teams" (ADR 1201 D9). The override is small-team (D2).
2. **WL-11 "a deprecation notice for two releases".** There is no removal, so
   there is no countdown. The notice is a boot log line and a Data Health check.
3. **MAN-13 "keep the build ratchet to this repo's features".** Today it is not:
   the ratchet ships and the ceiling is 0. D4 fixes that.
4. **MAN-3 "a codemod that drafts the declaration for each feature".** Upstream
   finished without one. It is built for operators, and it drafts only (D5).
5. **WL-15 "a banner when an operator action is pending".** The app cannot read
   a release's operator actions. The banner follows Data Health `attention`
   checks (D6).
6. **WL-12 toggles for the admin pages.** Overridden by ADR 1167 D5. Recorded,
   not built.
7. **Pack table "Compose: switch the bundled image to one that includes
   pgvector".** Only in the override, for new installs (D2).
8. **MAN-12.** The file is under `docs/research/`, which is stripped, so the
   pointer serves stewards. The shipped reader is fixed in `ARCHITECTURE.md`.

## Open questions

- [ ] Has a real adopter repo hit the catalog test's red? Not measured. Assumed
      yes for any adopter with its own collection; P1 is first for that reason.
- [ ] The musl-to-glibc collation hazard on a Compose data directory. Assumed
      real. P10 measures it with a dump-and-restore, which avoids it either way.
- [ ] Whether `pack-preflight` should also parse Terraform variables and Bicep
      parameters, or only an env file. Assumed: env file plus `--set key=value`
      for the first version; the READMEs show the mapping.
- [ ] The pgvector image tag and MinIO tag to pin. Chosen at P7 from what is
      current then, and recorded in the README.

## Amendments this ADR makes

- **ADR 1182, "White-label and existing installs".** Add: "> **Corrected
  2026-12-03 (ADR 1217 D3–D4):** 'operator-added collections appear as
  undeclared' was true of the catalog and false of the gate. The catalog test
  shipped in the bundle with `UNDECLARED_CEILING = 0` and an exact-match check on
  `docs/data-catalog.json`, so an operator's own collection failed their
  `npm test`. The ratchet cases move to `test/steward/`; the shipped test
  validates declarations and tolerates namespaces the upstream catalog lacks."
- **ADR 1182, D5.** Add: "> **Updated 2026-12-03:** the equality check and both
  ceilings live in `test/steward/adr1182-data-catalog-ratchet.test.ts`
  (ADR 1217 D4)."
- **ADR 1167, Phases, row P3.** Add: "> **Defined 2026-12-03 (ADR 1217 D6):** the
  banner shows for superadmins when the shallow report has an `attention` check.
  It cannot list a release's `operatorActions`, which are not in the image."
- **ADR 1167, D3.** Add: "> **Addition 2026-12-03 (ADR 1217 D3):** a new check,
  `undeclared-collections`: `ok` at zero, otherwise `info` with the names."
- **ADR 1201, D9, the `compose` bullet.** Add: "> **Addition 2026-12-03
  (ADR 1217 D2):** `docker-compose.small-team.yml` adds pgvector, MinIO and the
  small-team declaration for new installs. The base file's images are unchanged,
  so an existing data directory is never started under a different image."
